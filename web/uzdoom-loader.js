// UZDoom web loader: IWAD/mod/soundfont management, launch, clean exit.
//
// The Emscripten module (uzdoom.js + uzdoom.wasm) is the native game engine
// compiled to WebAssembly. This script handles everything around it:
// picking files, plumbing them into IDBFS, driving the launch, surfacing
// progress, and catching the engine's exit so the UI can show a proper
// "session ended" panel instead of leaving a frozen canvas.
//
// IndexedDB layout (via Emscripten's IDBFS):
//   /wads                         — user IWADs and PK3s (selected at boot)
//   /home/web_user/.config        — engine config INI, save games, cache
//   /soundfonts                   — user-uploaded SF2 (in-memory only;
//                                    not mounted to IDBFS because the bundle
//                                    ships a server-hosted default)
(function () {
  'use strict';

  // ---- WebAudio NaN guard (must run before Emscripten OpenAL inits) ------
  //
  // Emscripten's OpenAL → WebAudio port can pass non-finite values
  // (NaN / ±Infinity) to AudioParam setters. The known source was its
  // Doppler formula (updateSourceSpace): it clamps a source's approach
  // speed to the speed of sound, so anything flying at the listener at or
  // above it divides by zero and the resulting playbackRate is ±Infinity or
  // NaN. With the engine's map-unit velocities against a speed of sound of
  // 343.3, an imp fireball (350 u/s) was enough. oalsound.cpp now sets the
  // global Doppler factor to 0, which removes that path. WebAudio throws
  // synchronously on non-finite input, the exception escapes the rAF
  // callback, and the main loop dies.
  //
  // Defense in depth: wrap the AudioParam setters to clamp non-finite to
  // zero. Silent audio glitch beats a hard crash mid-game.
  (function guardAudioParam() {
    if (typeof AudioParam === 'undefined') return;
    const proto = AudioParam.prototype;

    // `value` setter (the specific one tripping the crash).
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) {
      const origSet = desc.set;
      Object.defineProperty(proto, 'value', {
        get: desc.get,
        set(v) { origSet.call(this, Number.isFinite(v) ? v : 0); },
        configurable: true,
        enumerable: desc.enumerable,
      });
    }

    // Methods that also reject non-finite values — belt-and-suspenders
    // in case the OpenAL port ever reaches them with bad math.
    // Excluded: exponentialRampToValueAtTime — it rejects zero and
    // negative values too, so clamping NaN -> 0 would still throw. If
    // that path ever fires we'll see it in logs and handle with the
    // correct positive-minimum fallback.
    const methods = [
      'setValueAtTime',
      'linearRampToValueAtTime',
      'setTargetAtTime',
    ];
    for (const m of methods) {
      if (typeof proto[m] !== 'function') continue;
      const orig = proto[m];
      proto[m] = function (value, ...rest) {
        return orig.call(this, Number.isFinite(value) ? value : 0, ...rest);
      };
    }
  })();

  const IDB_WAD_MOUNT = '/wads';
  const IDB_CFG_MOUNT = '/home/web_user/.config';

  // ---- URL launcher args -------------------------------------------------
  //
  // Query-param driven auto-launch. Lets external links / terminal commands
  // boot straight into a specific IWAD + level + skill without touching the
  // picker UI. Every value is strictly validated — raw query-string -> argv
  // is a footgun for an engine with -file and console-command args.
  //
  // Schema (all params optional; absence means "use picker UI"):
  //   ?iwad=doom.wad          → -iwad <path>      (bundled name, or a file
  //                                                 already in IDBFS from a
  //                                                 prior upload session)
  //   ?file=a.pk3,b.pk3       → -file <paths>     (must already be in IDBFS;
  //                                                 capped at 10 entries)
  //   ?warp=1,1  or  ?warp=5  → -warp N [M]
  //   ?skill=4                → -skill N          (1-5)
  //   ?map=E1M1               → +map <name>       (alnum + underscore, 2-8)
  //   ?nomonsters=1           → -nomonsters
  //   ?fast=1                 → -fast
  //   ?respawn=1              → -respawn
  //   ?cheat=god,iddqd        → +god +iddqd       (allowlist only)
  //
  // Whitelist model: unknown params are ignored; values failing regex are
  // silently dropped. Never interpolate raw user strings into argv.

  const BUNDLED_IWADS = new Set([
    'freedoom1.wad',
    'freedoom2.wad',
  ]);

  // Argless cheat console commands. Anything taking arguments (summon,
  // give, changemap) is excluded — those expand the surface into free-form
  // strings and risk exposing things the player couldn't otherwise do.
  const SAFE_CHEATS = new Set([
    'god', 'iddqd', 'buddha', 'noclip', 'idclip',
    'notarget', 'fly', 'idfa', 'idkfa',
    'resurrect', 'kill',
  ]);

  // .ipk3 is a PK3 structured as an IWAD (Selaco, Hedon, Supplice). Treated
  // by UZDoom as an IWAD for purposes of game detection but delivered by the
  // author like any other pk3, so it needs to pass BOTH the iwad= and file=
  // URL validators.
  const RE_FILENAME_WAD = /^[a-z0-9_.-]+\.(wad|ipk3)$/i;
  const RE_FILENAME_MOD = /^[a-z0-9_.-]+\.(pk3|ipk3|pk7|wad|zip|deh|bex)$/i;
  const RE_WARP         = /^\d{1,2}(?:,\d{1,2})?$/;
  const RE_SKILL        = /^[1-5]$/;
  const RE_MAP          = /^[A-Za-z0-9_]{2,8}$/;
  const RE_CHEAT_LIST   = /^[a-z0-9_,]{1,80}$/i;

  function parseLauncherArgs(params = new URLSearchParams(window.location.search)) {
    const out = { iwad: null, files: [], argv: [], nomelt: false };

    // Opt-out for the picker-to-game melt transition. Iframe embedders
    // running their own reveal animation (fade-in, parent-page melt) can
    // set this so the inner transition doesn't double-animate with the
    // outer one. Also useful for kiosk / slideshow hosts that want a
    // straight cut.
    if (params.get('nomelt') === '1') out.nomelt = true;

    const iwad = params.get('iwad');
    if (iwad && RE_FILENAME_WAD.test(iwad)) out.iwad = iwad;

    const fileStr = params.get('file');
    if (fileStr) {
      for (const f of fileStr.split(',').slice(0, 10)) {
        if (RE_FILENAME_MOD.test(f)) out.files.push(f);
      }
    }

    const warp = params.get('warp');
    if (warp && RE_WARP.test(warp)) out.argv.push('-warp', ...warp.split(','));

    const skill = params.get('skill');
    if (skill && RE_SKILL.test(skill)) out.argv.push('-skill', skill);

    const map = params.get('map');
    if (map && RE_MAP.test(map)) out.argv.push('+map', map);

    if (params.get('nomonsters') === '1') out.argv.push('-nomonsters');
    if (params.get('fast')       === '1') out.argv.push('-fast');
    if (params.get('respawn')    === '1') out.argv.push('-respawn');

    const cheat = params.get('cheat');
    if (cheat && RE_CHEAT_LIST.test(cheat)) {
      for (const c of cheat.toLowerCase().split(',')) {
        if (SAFE_CHEATS.has(c)) out.argv.push('+' + c);
      }
    }
    return out;
  }

  // Effective launch config. Starts as the URL params; may be replaced by
  // the server's boot.json default (see loadBootConfig) when the URL doesn't
  // name an IWAD itself. `let` because the swap happens after an async fetch.
  let launcherArgs = parseLauncherArgs();

  // ---- Server-side default launch (boot.json) ----------------------------
  //
  // A deployment can auto-launch a specific game with zero URL params by
  // mounting a boot.json next to its side-loaded WADs:
  //
  //   /srv/private/boot.json:
  //     { "iwad": "doom2.wad", "file": "brutal22test6.pk3", "skill": 4 }
  //
  // Keys mirror the URL params (iwad, file, warp, skill, map, nomonsters,
  // fast, respawn, cheat, nomelt) and go through the exact same whitelist
  // validation — boot.json is server-controlled, but there is no reason to
  // give it a wider surface than the URL gets. Explicit URL params still
  // win: a URL that names an iwad bypasses boot.json entirely, so shared
  // links keep working on a kiosk deployment. No boot.json (404) means the
  // picker UI as usual.
  async function loadBootConfig() {
    let resp;
    try {
      resp = await fetch('private/boot.json', { cache: 'no-store' });
    } catch (e) {
      return null; // network error — treat like absence
    }
    if (!resp.ok) return null;
    try {
      const j = await resp.json();
      const p = new URLSearchParams();
      for (const k of ['iwad', 'warp', 'skill', 'map', 'cheat']) {
        if (typeof j[k] === 'string' || typeof j[k] === 'number') p.set(k, String(j[k]));
      }
      if (Array.isArray(j.file)) p.set('file', j.file.join(','));
      else if (typeof j.file === 'string') p.set('file', j.file);
      for (const k of ['nomonsters', 'fast', 'respawn', 'nomelt']) {
        if (j[k] === 1 || j[k] === '1' || j[k] === true) p.set(k, '1');
      }
      return parseLauncherArgs(p);
    } catch (e) {
      console.warn('[uzdoom-loader] private/boot.json exists but is invalid, ignoring:', e);
      return null;
    }
  }

  // ---- Side-loaded files ---------------------------------------------------
  //
  // WADs and mods that live under /private/ on the server but are NOT
  // shipped in the repo or the Docker image — runtime-mounted volumes
  // (docker run -v /host/wads:/srv/private:ro). Any launch-referenced file
  // (iwad or mod) that is missing from IDBFS is fetched from
  // private/<name>, written to /wads/<name>, and persisted to IndexedDB so
  // subsequent loads can check for updates without downloading the body.
  //
  // No lookup table needed: names have already passed the strict filename
  // regexes (no slashes, no traversal), and a name the server doesn't have
  // simply 404s and falls through to the existing missing-file handling.
  // Paths are relative so the app keeps working when a reverse proxy mounts
  // it under a subpath.
  function sideloadPath(name) {
    return 'private/' + name.toLowerCase();
  }

  const state = {
    iwad: null,       // { name, data, bundled? }
    mods: [],         // [{ name, data }]
    soundfont: null,  // { name, data }
    ready: false,
    launched: false,
    engineRunning: false, // callMain has returned into the main loop
    exited: false,
  };

  // ---- DOM helpers -------------------------------------------------------

  function $(id) { return document.getElementById(id); }
  function setStatus(msg) { Module.setStatus(msg); }
  function setStatusRight(msg) { $('statusRight').textContent = msg || ''; }
  function formatBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  // ---- File reading + drag/drop -----------------------------------------

  function readFile(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve({ name: file.name, data: new Uint8Array(r.result) });
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(file);
    });
  }

  // Wire a .picker element to accept both click-to-browse AND drag-drop.
  // `onFiles` receives a FileList-or-Array. Prevent default on drag events
  // across the whole window so a missed drop doesn't open the file in the
  // browser (the usual "oh no my WAD opened as binary garbage" failure).
  function wirePicker(pickerId, onFiles) {
    const picker = $(pickerId);
    const input = picker.querySelector('input[type=file]');

    input.addEventListener('change', (e) => {
      // Snapshot into a plain Array BEFORE clearing input.value.
      // Rationale: onFiles is async — the first `await readFile(...)`
      // inside it yields control back here, at which point
      // `input.value = ''` executes and empties the live FileList that
      // onFiles was still iterating over. Subsequent for-of iterations
      // then read undefined and only the first file ever gets saved.
      // (Drag-drop path is unaffected: its FileList comes from
      // e.dataTransfer and isn't tied to this input's value.)
      const files = e.target.files ? Array.from(e.target.files) : [];
      input.value = ''; // reset first so re-picking the same filename refires change
      if (files.length) onFiles(files);
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      picker.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        picker.classList.add('drag');
      });
    });
    ['dragleave', 'dragend', 'drop'].forEach((evt) => {
      picker.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        picker.classList.remove('drag');
      });
    });
    picker.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        onFiles(e.dataTransfer.files);
      }
    });
  }

  // Global drag-drop guard so an accidental miss doesn't navigate away.
  ['dragover', 'drop'].forEach((evt) => {
    window.addEventListener(evt, (e) => { e.preventDefault(); }, false);
  });

  // ---- Picker wiring -----------------------------------------------------

  wirePicker('iwadPicker', async (files) => {
    state.iwad = await readFile(files[0]);
    $('iwadDesc').textContent = `${state.iwad.name} — ${formatBytes(state.iwad.data.length)}`;
    $('iwadPicker').classList.add('filled');
    $('launchBtn').disabled = false;
  });

  wirePicker('modPicker', async (files) => {
    for (const f of files) state.mods.push(await readFile(f));
    renderModChips();
  });

  wirePicker('sfPicker', async (files) => {
    state.soundfont = await readFile(files[0]);
    $('sfDesc').textContent = `${state.soundfont.name} — ${formatBytes(state.soundfont.data.length)}`;
    $('sfPicker').classList.add('filled');
  });

  function renderModChips() {
    const chips = $('modChips');
    const desc = $('modDesc');
    chips.innerHTML = '';
    if (state.mods.length === 0) {
      desc.textContent = 'No mods selected. Multi-select supported.';
      $('modPicker').classList.remove('filled');
      return;
    }
    desc.textContent = `${state.mods.length} file(s) — load order = selection order`;
    $('modPicker').classList.add('filled');
    state.mods.forEach((m, idx) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const name = document.createElement('span');
      name.className = 'name'; name.textContent = m.name; name.title = m.name;
      const size = document.createElement('span');
      size.className = 'size'; size.textContent = formatBytes(m.data.length);
      const btn = document.createElement('button');
      btn.type = 'button'; btn.textContent = '×'; btn.title = 'Remove';
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        state.mods.splice(idx, 1);
        renderModChips();
      });
      chip.appendChild(name); chip.appendChild(size); chip.appendChild(btn);
      chips.appendChild(chip);
    });
  }

  // ---- Launch buttons ----------------------------------------------------

  $('useFreedoomBtn').addEventListener('click', () => {
    // Served next to the page and downloaded at launch (fetchBundledIwad).
    state.iwad = { name: 'freedoom1.wad (bundled)', data: null, bundled: 'freedoom1.wad' };
    $('iwadDesc').textContent = 'freedoom1.wad (bundled, downloaded at launch)';
    $('iwadPicker').classList.add('filled');
    $('launchBtn').disabled = false;
    setStatus('Ready to launch with Freedoom.');
  });

  $('launchBtn').addEventListener('click', async () => {
    if (state.launched) return;
    state.launched = true;
    $('launchBtn').disabled = true;
    setStatus('Launching engine…');

    // Hand over to the engine. onRuntimeInitialized fires once the WASM
    // module is instantiated; if it already has, boot immediately.
    if (Module && Module.calledRun) {
      bootEngine();
    } else {
      Module.onRuntimeInitialized = bootEngine;
    }
  });

  // ---- Serialized IDBFS write ------------------------------------------
  //
  // Emscripten's IDBFS.syncfs opens a fresh IndexedDB `readwrite` transaction
  // per call. If a second call fires while the first's get/put ops haven't
  // completed, the second tx's objectStore request throws
  // `InvalidStateError: The database connection is closing` (or, worse, the
  // runtime aborts). Savegames, file downloads, and lifecycle events can
  // all request a write in the same tick.
  //
  // Guarantees:
  //   * At most one FS.syncfs(false, ...) in flight at any time.
  //   * Multiple callers while one is in flight COALESCE into a single
  //     follow-up call — IDB writes are idempotent for our usage, so a
  //     third+ request during the same window is indistinguishable from
  //     the second waiting one.
  // Never write until the initial pull succeeds. A hidden tab during startup
  // could otherwise push an empty filesystem over an existing save.
  let storageReady = false;
  let _syncInFlight = null;
  let _syncQueued   = null;

  function syncSavesToIDB() {
    if (!storageReady || typeof FS === 'undefined') return Promise.resolve();
    if (_syncInFlight) {
      if (!_syncQueued) {
        _syncQueued = _syncInFlight.then(() => {
          _syncQueued = null;
          return _doSyncWrite();
        });
      }
      return _syncQueued;
    }
    return _doSyncWrite();
  }

  // The engine routes its own flushes (uzdoom_sync_saves) through here too.
  Module.syncSavesToIDB = syncSavesToIDB;

  // Native UZDoom writes its config INI on exit, which closing a tab never
  // reaches. Write it before each flush so menu settings, key bindings and
  // mod options survive a reload.
  function flushToIDB() {
    if (state.engineRunning && !state.exited && typeof Module._uzdoom_save_config === 'function') {
      try { Module._uzdoom_save_config(); } catch (e) { console.warn('[uzdoom-loader] config save failed:', e); }
    }
    return syncSavesToIDB();
  }

  // Ask once, after the first savegame, for storage the browser won't evict
  // under disk pressure (or after 7 days idle, in Safari). Chrome decides
  // silently; Firefox shows a prompt, which is why this waits for a save
  // rather than firing on page load.
  let persistRequested = false;
  Module.onGameSaved = async function () {
    if (persistRequested || !navigator.storage || !navigator.storage.persist) return;
    persistRequested = true;
    try {
      const granted = await navigator.storage.persisted?.() || await navigator.storage.persist();
      console.log('[uzdoom-loader] persistent storage ' + (granted ? 'granted' : 'not granted'));
    } catch (e) { /* Storage permissions are optional. */ }
  };

  function _doSyncWrite() {
    _syncInFlight = new Promise((resolve, reject) => {
      FS.syncfs(false, (err) => err ? reject(err) : resolve());
    }).catch((err) => console.warn('[syncfs] write:', err))
      .finally(() => { _syncInFlight = null; });
    return _syncInFlight;
  }

  // ---- Engine exit handling ---------------------------------------------
  //
  // Two hooks fire in sequence when the engine quits cleanly:
  //   1. Module.onEngineExit(code, reason) — invoked from d_main.cpp's
  //      D_DoomLoop_EmscTick catch block after M_SaveDefaultsFinal has
  //      written the INI to MEMFS and uzdoom_sync_saves has kicked off an
  //      IDBFS->IndexedDB flush. This runs BEFORE the WASM runtime tears
  //      down, so FS is still usable here.
  //   2. Module.onExit(code) — Emscripten built-in, runs after the runtime
  //      exits. FS may or may not still be queryable depending on browser.
  //
  // We do the visible UI swap in onEngineExit so the user sees the "Session
  // ended" panel the moment they pick Quit, not after runtime teardown.
  // We add a safety net: if onEngineExit never fires (e.g. the engine
  // aborts hard without running the catch block), onExit still shows the
  // panel.

  let exitPanelShown = false;
  let restarting = false;
  let fatalErrorText = null;
  function showExitPanel(code, reason) {
    if (exitPanelShown || restarting) return;
    exitPanelShown = true;
    state.exited = true;
    if (!reason && fatalErrorText) reason = fatalErrorText;
    if (reason && /Could not (re)?alloc/.test(reason)) reason += ' — the browser ran out of memory for the game.';

    if (document.pointerLockElement === $('canvas')) document.exitPointerLock();
    if (document.fullscreenElement === $('canvas')) document.exitFullscreen().catch(() => {});
    $('canvas').classList.add('hidden');
    $('fsBtn').classList.add('hidden');
    $('boot').classList.add('hidden');
    $('exited').classList.remove('hidden');

    const outcome = $('exitOutcome');
    const reasonEl = $('exitReason');
    if (code === 0 || reason === 'quit' || reason === 'restart') {
      outcome.className = 'outcome ok';
      outcome.textContent = 'Thanks for playing.';
      reasonEl.textContent = '';
    } else if (reason) {
      outcome.className = 'outcome err';
      outcome.textContent = 'Engine exited unexpectedly.';
      reasonEl.textContent = 'Reason: ' + reason + ' (code ' + code + ')';
    } else {
      outcome.className = 'outcome err';
      outcome.textContent = 'Engine exited.';
      reasonEl.textContent = 'Exit code: ' + code;
    }
  }

  Module.onEngineExit = function (code, reason) {
    // Second-chance sync: the engine already kicked one off, but issuing
    // another here costs nothing and guards against that one racing with
    // atexit runtime teardown on older browsers. Goes through the
    // serializer so it coalesces with any periodic-interval sync already
    // mid-flight.
    const synced = syncSavesToIDB();
    if (reason === 'restart') {
      // debug_restart can't re-enter main() in the browser, so reload the
      // page, which relaunches with the same settings. The runtime exits
      // right after this, which can leave the flush unanswered: don't wait
      // on it for long.
      restarting = true;
      state.exited = true;
      setStatus('Restarting…');
      const reload = () => location.reload();
      synced.then(reload, reload);
      setTimeout(reload, 1000);
      return;
    }
    showExitPanel(code, reason);
  };

  // I_FatalError text (bad mod, missing IWAD lump, ...). The engine exits
  // right after, and the exit panel shows this instead of a bare code.
  Module.onFatalError = function (text) {
    fatalErrorText = text.trim() || null;
  };

  // A wasm trap or abort() kills the main loop and leaves a frozen
  // canvas; say so and save what can be saved.
  function onCrash(reason) {
    if (!state.engineRunning || state.exited) return;
    console.error('[uzdoom-loader] engine crashed:', reason);
    syncSavesToIDB();
    showExitPanel(-1, 'The engine crashed (' + reason + ').');
  }
  Module.onAbort = function (what) {
    if (!window.crossOriginIsolated || state.exited) return;
    if (state.engineRunning) onCrash(String(what || 'abort'));
    else showExitPanel(-1, fatalErrorText || String(what || 'Engine startup aborted.'));
  };
  window.addEventListener('error', (e) => {
    const err = e.error;
    if ((typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) ||
        /^(RuntimeError|Aborted\()/.test(String(err && err.message ? err.message : e.message))) {
      onCrash(String(err && err.message ? err.message : e.message));
    }
  });

  Module.onExit = function (code) {
    // Runtime has ended. If onEngineExit didn't fire (abort path), show
    // the panel now. Don't touch FS — it may no longer be valid.
    showExitPanel(code, null);
  };

  // Relaunch = page reload. Simpler and more reliable than trying to
  // re-instantiate the module in-place (would need to reset every global,
  // reattach every listener, and Emscripten doesn't really support it).
  $('relaunchBtn').addEventListener('click', () => {
    // Best-effort sync on the way out so the engine's final state makes
    // it to IndexedDB. Goes through the serializer so it queues behind any
    // in-flight onEngineExit write rather than racing it.
    syncSavesToIDB().then(() => location.reload(), () => location.reload());
    setTimeout(() => location.reload(), 500); // safety timeout
  });

  // ---- FS mounting + user file writes ------------------------------------

  let mounted = false;
  function restoreStorage(ready) {
    // A missing IWAD returns to the picker. Reuse the populated mounts on retry.
    if (mounted) return ready();
    FS.mkdirTree(IDB_WAD_MOUNT);
    FS.mkdirTree(IDB_CFG_MOUNT);
    FS.mount(IDBFS, {}, IDB_WAD_MOUNT);
    FS.mount(IDBFS, {}, IDB_CFG_MOUNT);
    mounted = true;
    FS.syncfs(true, (err) => {
      if (err) console.warn('[syncfs] restore failed, disabling writes:', err);
      storageReady = !err;
      ready();
    });
  }

  function fsExists(path) {
    try { FS.stat(path); return true; } catch (e) { return false; }
  }

  function writeUserFiles() {
    const args = [];
    const uploads = [];
    if (state.iwad && state.iwad.bundled) {
      if (!fsExists('/' + state.iwad.bundled)) {
        throw new Error('Could not download ' + state.iwad.bundled + '. Check the connection and try again.');
      }
      args.push('-iwad', '/' + state.iwad.bundled);
    } else if (state.iwad && state.iwad.persisted) {
      // Launcher-URL path: IWAD was uploaded in a previous session and
      // synced into IDBFS. No in-memory bytes to write — just reference it.
      const p = IDB_WAD_MOUNT + '/' + state.iwad.name;
      if (!fsExists(p)) {
        throw new Error('IWAD "' + state.iwad.name + '" is not in storage yet. ' +
                        'Upload it once through the picker, then reuse this URL.');
      }
      args.push('-iwad', p);
    } else if (state.iwad) {
      const p = IDB_WAD_MOUNT + '/' + state.iwad.name;
      FS.writeFile(p, state.iwad.data);
      uploads.push(state.iwad.name);
      args.push('-iwad', p);
    }
    for (const m of state.mods) {
      const p = IDB_WAD_MOUNT + '/' + m.name;
      if (m.persisted) {
        // Missing persisted mods are non-fatal — drop with a warning so a
        // stale URL still boots the IWAD instead of hard-failing.
        if (!fsExists(p)) {
          console.warn('[launcher] mod "' + m.name + '" not in IDBFS, skipping');
          continue;
        }
      } else {
        FS.writeFile(p, m.data);
        uploads.push(m.name);
      }
      args.push('-file', p);
    }
    if (uploads.length) {
      // A picker upload takes precedence over any same-named server file.
      const meta = readSideloadMeta();
      for (const name of uploads) meta[name] = { local: true };
      FS.writeFile(SIDELOAD_META, JSON.stringify(meta));
      syncSavesToIDB();
    }
    // User-supplied SoundFont overrides the server-hosted default. The
    // ZMusic stub probes /soundfonts/uzdoom.sf2 first, then /soundfont.sf2,
    // so writing to the first path wins.
    if (state.soundfont) {
      try { FS.mkdirTree('/soundfonts'); } catch (e) {}
      FS.writeFile('/soundfonts/uzdoom.sf2', state.soundfont.data);
    }
    // Launcher query-string args land LAST so they override any defaults
    // the picker flow might imply. Safe by construction: every entry was
    // validated at parse time.
    args.push(...launcherArgs.argv);
    return args;
  }

  // ---- Core asset fetch with per-asset progress --------------------------
  //
  // Engine assets live next to uzdoom.html on the server (uzdoom.pk3,
  // game_support.pk3, brightmaps, lights, default soundfont, etc.). They
  // total a few tens of MB on a cold load, so showing per-asset progress
  // matters — without it, users on slow links think the page is hung.

  const CORE_ASSETS = [
    { url: 'uzdoom.pk3',              fs: '/uzdoom.pk3' },
    // game_support.pk3 provides IWADINFO. Without it, the IWAD detector
    // can't match filenames and fails with "Cannot find IWAD".
    { url: 'game_support.pk3',        fs: '/game_support.pk3' },
    { url: 'brightmaps.pk3',          fs: '/brightmaps.pk3' },
    { url: 'lights.pk3',              fs: '/lights.pk3' },
    { url: 'game_widescreen_gfx.pk3', fs: '/game_widescreen_gfx.pk3' },
    { url: 'soundfonts/uzdoom.sf2',   fs: '/soundfonts/uzdoom.sf2' },
  ];

  function renderAssetList(assets) {
    const list = $('assetList');
    list.classList.add('show');
    list.innerHTML = '';
    assets.forEach((a) => {
      const el = document.createElement('div');
      el.className = 'pending';
      el.dataset.url = a.url;
      el.textContent = '   ' + a.url;
      list.appendChild(el);
    });
  }

  function markAsset(url, state, bytesText) {
    const list = $('assetList');
    const el = list.querySelector(`[data-url="${CSS.escape(url)}"]`);
    if (!el) return;
    el.className = state;
    const prefix = state === 'done' ? '✓  '
                 : state === 'fail' ? '✗  '
                 : '·  ';
    el.textContent = prefix + url + (bytesText ? '   ' + bytesText : '');
  }

  // Streaming fetch with Content-Length-based progress. Falls back to a
  // single-buffer read if the server didn't expose Content-Length (e.g.
  // gzip encoding drops it). `onResponse` sees the response headers.
  async function fetchWithProgress(url, onProgress, { init, onResponse } = {}) {
    const resp = await fetch(url, init);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    if (onResponse) onResponse(resp);
    const total = parseInt(resp.headers.get('Content-Length') || '0', 10);
    if (!resp.body || !resp.body.getReader || !total) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (onProgress) onProgress(buf.length, buf.length || -1);
      return buf;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress) onProgress(received, total);
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  async function fetchCoreAssets() {
    $('progress').style.display = 'block';
    renderAssetList(CORE_ASSETS);
    const bar = $('progress').querySelector('.bar');

    let totalBytes = 0;
    for (let i = 0; i < CORE_ASSETS.length; i++) {
      const a = CORE_ASSETS[i];
      setStatus(`Fetching ${a.url}…`);
      setStatusRight(`${i + 1}/${CORE_ASSETS.length}`);
      try {
        const buf = await fetchWithProgress(Module.locateFile(a.url), (recv, total) => {
          const pct = total > 0 ? (recv / total * 100) : 0;
          markAsset(a.url, 'pending',
            total > 0 ? `${formatBytes(recv)} / ${formatBytes(total)} (${pct.toFixed(0)}%)`
                      : formatBytes(recv));
          // Approximate overall progress: per-asset % divided across the list.
          const overall = ((i + (total > 0 ? recv / total : 0)) / CORE_ASSETS.length) * 100;
          bar.style.width = overall.toFixed(1) + '%';
        });
        const dir = a.fs.substring(0, a.fs.lastIndexOf('/'));
        if (dir) { try { FS.mkdirTree(dir); } catch (e) {} }
        FS.writeFile(a.fs, buf);
        totalBytes += buf.length;
        markAsset(a.url, 'done', formatBytes(buf.length));
      } catch (e) {
        console.warn('asset fetch failed:', a.url, e);
        markAsset(a.url, 'fail', String(e.message || e));
        // Non-fatal — some assets (brightmaps, widescreen gfx) are optional.
      }
    }
    bar.style.width = '100%';
    setStatusRight(`Loaded ${formatBytes(totalBytes)}`);
  }

  // A side-loaded file stays in IDBFS after its first download. To notice
  // when the server's copy changes (a new mod build under the same name),
  // the loader records each file's HTTP validators and compares them with
  // a HEAD request on later launches.
  const SIDELOAD_META = IDB_WAD_MOUNT + '/.sideload.json';

  function readSideloadMeta() {
    try {
      const meta = JSON.parse(FS.readFile(SIDELOAD_META, { encoding: 'utf8' }));
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) return meta;
    } catch (e) { /* First launch or invalid metadata. */ }
    return {};
  }

  function validatorsOf(resp) {
    return {
      etag: resp.headers.get('ETag'),
      modified: resp.headers.get('Last-Modified'),
      size: parseInt(resp.headers.get('Content-Length') || '', 10) || null,
    };
  }

  function sameValidators(a, b) {
    if (a.etag && b.etag) return a.etag === b.etag;
    return !!a.modified && a.modified === b.modified && a.size === b.size;
  }

  // Before metadata existed, picker uploads and downloads shared a directory.
  // Preserve a different local file during migration. Compare in chunks so a
  // large mod doesn't need another full-size copy in memory.
  function preserveLegacyFile(name, path, bytes) {
    if (FS.stat(path).size === bytes.length) {
      const stream = FS.open(path, 'r');
      try {
        const chunk = new Uint8Array(65536);
        let offset = 0;
        while (offset < bytes.length) {
          const n = FS.read(stream, chunk, 0, Math.min(chunk.length, bytes.length - offset));
          if (!n || !chunk.subarray(0, n).every((v, i) => v === bytes[offset + i])) break;
          offset += n;
        }
        if (offset === bytes.length) return;
      } finally {
        FS.close(stream);
      }
    }
    const dir = IDB_WAD_MOUNT + '/.legacy';
    FS.mkdirTree(dir);
    if (!fsExists(dir + '/' + name)) FS.rename(path, dir + '/' + name);
  }

  // Whether the cached copy still matches the server. Offline, or
  // when the server doesn't have the file, the cached copy wins.
  async function sideloadIsCurrent(name, cached) {
    if (cached?.local) return true;
    let resp;
    try {
      resp = await fetch(sideloadPath(name), { method: 'HEAD', cache: 'no-store' });
    } catch (e) {
      return true;
    }
    if (!resp.ok) return true;
    // A matching size alone can't establish freshness. Refresh old entries
    // once before recording validators from the actual download.
    return cached && sameValidators(cached, validatorsOf(resp));
  }

  // Fetch launch-referenced files (IWAD and mods) from the server's
  // /private/ mount when they aren't in IDBFS yet or the server's copy has
  // changed. Per-file failures are non-fatal: a missing IWAD surfaces
  // through writeUserFiles' clear error, a missing mod is skipped there
  // with a warning. Afterwards we syncfs so later loads read the files
  // straight from IndexedDB.
  async function resolveSideloadedFiles() {
    const wanted = [];
    if (state.iwad && state.iwad.persisted) wanted.push(state.iwad.name);
    for (const m of state.mods) {
      if (m.persisted) wanted.push(m.name);
    }
    if (wanted.length === 0) return;

    const meta = readSideloadMeta();
    let downloaded = false;
    for (const name of new Set(wanted)) {
      const p = IDB_WAD_MOUNT + '/' + name;
      if (fsExists(p)) {
        setStatus(`Checking ${name}…`);
        if (await sideloadIsCurrent(name, meta[name])) continue;
        console.log(`[uzdoom-loader] ${name} changed on the server, downloading it again`);
      }

      setStatus(`Fetching ${name}…`);
      try {
        let server = null;
        const buf = await fetchWithProgress(sideloadPath(name), (recv, total) => {
          setStatusRight(
            total > 0
              ? `${name}: ${formatBytes(recv)} / ${formatBytes(total)} (${(recv / total * 100).toFixed(0)}%)`
              : `${name}: ${formatBytes(recv)}`
          );
        }, {
          // The copy lives in IDBFS; keeping a second one in the HTTP
          // cache would only waste disk, and an old immutable entry there
          // would hide the server's update.
          init: { cache: 'no-store' },
          onResponse: (resp) => { server = validatorsOf(resp); },
        });
        if (!meta[name] && fsExists(p)) preserveLegacyFile(name, p, buf);
        FS.writeFile(p, buf);
        meta[name] = server;
        downloaded = true;
        console.log(`[uzdoom-loader] side-loaded ${name} (${formatBytes(buf.length)})`);
      } catch (e) {
        console.warn(`[uzdoom-loader] side-load failed for ${name}:`, e);
      }
    }
    if (downloaded) {
      FS.writeFile(SIDELOAD_META, JSON.stringify(meta));
      // Persist to IndexedDB so the next launch finds them without a fetch.
      syncSavesToIDB();
    }
  }

  // Freedoom ships as plain files next to the page rather than preloaded
  // into uzdoom.data, so only players who pick it download it.
  async function fetchBundledIwad() {
    if (!state.iwad || !state.iwad.bundled) return;
    const name = state.iwad.bundled;
    const url = 'freedoom/' + name;
    setStatus(`Fetching ${name}…`);
    try {
      const buf = await fetchWithProgress(Module.locateFile ? Module.locateFile(url) : url, (recv, total) => {
        setStatusRight(total > 0 ? `${name}: ${(recv / total * 100).toFixed(0)}%` : `${name}: ${formatBytes(recv)}`);
      });
      FS.writeFile('/' + name, buf);
    } catch (e) {
      console.warn(`[uzdoom-loader] could not fetch ${name}:`, e);
    }
  }

  function bootEngine() {
    setStatus('Syncing saves from IndexedDB…');
    restoreStorage(async () => {
      try { await fetchCoreAssets(); }
      catch (e) { console.error('core asset fetch failed', e); }

      await fetchBundledIwad();

      // Check the server for missing or updated launch files.
      await resolveSideloadedFiles();

      let userArgs;
      try {
        userArgs = writeUserFiles();
      } catch (e) {
        // Almost always a launcher URL referencing an IWAD that hasn't
        // been uploaded yet. Re-arm the picker so the user can fix it
        // without reloading.
        console.error('[uzdoom-loader] file preparation failed:', e);
        setStatus(String(e.message || e));
        state.launched = false;
        state.iwad = null;
        state.mods = [];
        renderModChips();
        $('iwadDesc').textContent = 'No IWAD selected.';
        $('iwadPicker').classList.remove('filled');
        $('launchBtn').disabled = true;
        return;
      }
      // Two engine defaults need overriding for the web port.
      //
      // +vid_fullscreen 0 — ALWAYS. The engine's default (1) makes it call
      // Element.requestFullscreen() on its first focused frame, putting the
      // game canvas into real browser fullscreen. That occludes EVERY
      // other DOM element (including our melt overlay) regardless of
      // z-index, because nothing above a fullscreen element renders.
      // Users who want fullscreen can still toggle it via the in-page
      // fsBtn or the engine's own Video Options menu — we just don't
      // force it on the Launch click.
      //
      // +i_pauseinbackground 0 — IFRAME ONLY. Default (1) halts rendering
      // when the window doesn't have focus. Standalone that's fine (save
      // CPU on tab-switch). Inside a cross-origin iframe the window
      // never has focus until first interaction, so the game would
      // appear frozen behind the melt.
      userArgs.push('+vid_fullscreen', '0');
      if (window.self !== window.top) {
        userArgs.push('+i_pauseinbackground', '0');
      }
      Module.arguments = userArgs;
      console.log('[uzdoom-loader] launching with argv:', userArgs);
      setStatus('Booting engine…');

      // Notify the host page that we're about to start the engine. The
      // parent uses this as a melt-transition timing signal — no more
      // 13s empirical wait.
      try {
        if (window.self !== window.top) {
          window.parent.postMessage({ type: 'uzdoom:launched' }, '*');
        }
      } catch (e) { /* not embedded, or security-restricted */ }

      // Reveal sequence — the fun part.
      //
      // Default path is a screen-melt from the boot panel to the live
      // engine, matching Doom's own intermission transition. Because
      // that requires snapshotting the boot panel while it's still
      // painted and starting the animation after the engine has drawn
      // at least one frame, the ordering is fussier than the simple
      // "hide boot, show canvas" swap it used to be:
      //
      //   1. Make the canvas visible UNDERNEATH the still-shown boot
      //      panel (boot has higher z-index, so it keeps covering).
      //   2. Snapshot the viewport via UZDoomMelt.snapshot() — this
      //      serializes the DOM through an SVG foreignObject and gets
      //      us a decoded <img> of exactly what the user is looking at.
      //   3. Enter the engine's main loop (callMain returns almost
      //      immediately; actual rendering happens on subsequent rAFs).
      //   4. Hide the boot panel now that the snapshot is captured.
      //      From this moment on, the canvas is what's on screen, but
      //      the engine may not have drawn its first GL frame yet.
      //   5. Wait a few rAFs. Then overlay the snapshot at z:15 and
      //      run the melt, revealing the game behind it.
      //
      // Failure mode: if the melt module is missing, the user opted
      // out via ?nomelt=1, or snapshot fails for any reason, we fall
      // back to a straight cut — same behaviour as before the melt
      // existed. The revealCut() helper centralises the "no melt"
      // path so either branch converges on the same final state.
      $('canvas').classList.remove('hidden');
      $('canvas').focus();

      // Fires once the game is fully visible — whether we got there via
      // the melt or a straight cut. Distinct from `uzdoom:launched`
      // (which fires pre-callMain): listeners that want the
      // "engine is actually on screen" moment use this one.
      const announceReveal = () => {
        try {
          if (window.self !== window.top) {
            window.parent.postMessage({ type: 'uzdoom:revealed' }, '*');
          }
        } catch (e) { /* cross-origin restricted or not framed */ }
      };
      const revealCut = () => {
        $('boot').classList.add('hidden');
        $('fsBtn').classList.remove('hidden');
        announceReveal();
      };

      const wantMelt = !launcherArgs.nomelt && typeof window.UZDoomMelt === 'object';
      let snapshotPromise = null;
      if (wantMelt) {
        // Kick off the snapshot BEFORE callMain — the boot panel is
        // still fully painted and no engine tick has had a chance to
        // invalidate layout yet. Awaited below after callMain.
        snapshotPromise = window.UZDoomMelt.snapshot().catch((e) => {
          console.warn('[uzdoom-loader] melt snapshot failed:', e);
          return null;
        });
      }

      try {
        Module.callMain(userArgs);
        if (state.exited) return;
        state.engineRunning = true;
      } catch (e) {
        // ExitStatus is normal exit — handled via Module.onExit.
        if (e && e.name === 'ExitStatus') return;
        console.error(e);
        showExitPanel(-1, String(e.message || e));
        return;
      }

      if (!wantMelt) { revealCut(); return; }

      // Await snapshot, then hand off to the melt. Wrapped in an IIFE
      // so we don't force bootEngine's outer function to be async all
      // the way up the chain (keeps the callMain catch above simple).
      (async () => {
        const snap = await snapshotPromise;
        if (state.exited) return;
        if (!snap) { revealCut(); return; }

        // Wait a few rAFs for the engine's first draw to land on the
        // canvas. Without this the melt reveals black pixels while the
        // first tick is still compiling shaders / uploading fonts.
        // Three frames ≈ 50 ms at 60 Hz — not enough to feel laggy,
        // plenty for the first swap on a warm cache.
        //
        // The wait happens BEFORE hiding boot. If we hid boot first and
        // then waited three rAFs, the user would see the Freedoom title
        // card flash through during that ~50 ms window (the boot panel
        // is no longer hiding the canvas, but the melt overlay hasn't
        // been installed yet). Ordering the wait first keeps the boot
        // panel hiding the canvas right up until the overlay appears.
        await new Promise((r) => requestAnimationFrame(
          () => requestAnimationFrame(
            () => requestAnimationFrame(r))));

        // Install the overlay FIRST — runOn attaches the overlay canvas
        // above everything (z-index 2147483647) and synchronously paints
        // the snapshot into it, so the canvas underneath boot is still
        // covered. Hiding boot in the same turn is then seamless:
        // boot disappears and the overlay (showing the snapshot of
        // boot) takes its place with no visible transition.
        if (state.exited) return;
        window.UZDoomMelt.runOn(snap, announceReveal);
        $('boot').classList.add('hidden');
        $('fsBtn').classList.remove('hidden');
      })();
    });
  }

  // ---- Periodic save sync + visibility / unload hooks --------------------
  //
  // Five moments can flush MEMFS -> IndexedDB:
  //   1. Every 30 s while the game is running (baseline checkpoint).
  //   2. When the tab becomes hidden (user alt-tabs, switches or closes
  //      the tab — browsers fire this before unloading).
  //   3. On pagehide / beforeunload (best-effort; browsers don't wait).
  //   4. Right after a savegame is written (uzdoom_game_saved).
  //   5. On engine exit via uzdoom_sync_saves from D_DoomLoop_EmscTick.
  // The first three write the config INI first. Each one is fire-and-
  // forget; IndexedDB writes are idempotent.

  setInterval(() => {
    if (!state.launched || state.exited) return;
    flushToIDB();
  }, 30000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    if (!state.launched || state.exited) return;
    flushToIDB();
  });

  for (const evt of ['pagehide', 'beforeunload']) {
    window.addEventListener(evt, () => {
      if (!state.launched || state.exited) return;
      flushToIDB();
    });
  }

  // ---- Fullscreen toggle -------------------------------------------------
  //
  // The fullscreen button is deliberately minimal (semi-transparent, top-
  // right). F11 works too via the browser. Emscripten's
  // Module.requestFullscreen would also work, but it can fight with SDL's
  // resize handler, so we use the standard DOM API on the canvas directly.

  // Let Escape open the menu in fullscreen. Holding it still exits
  // fullscreen, and other browser shortcuts keep their normal behavior.
  document.addEventListener('fullscreenchange', () => {
    const kb = navigator.keyboard;
    if (!kb || !kb.lock) return;
    if (document.fullscreenElement === $('canvas')) kb.lock(['Escape']).catch(() => {});
    else kb.unlock?.();
  });

  function toggleFullscreen() {
    const c = $('canvas');
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (c.requestFullscreen) {
      c.requestFullscreen({ navigationUI: 'hide' }).catch((e) => {
        console.warn('fullscreen request failed', e);
      });
    }
  }
  $('fsBtn').addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    $('fsBtn').textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
  });

  // ---- Reset saved data --------------------------------------------------
  //
  // Wipes IDBFS-backed IndexedDB databases. This lets users recover from a
  // stuck state ("my Brutal Doom save broke the game, how do I start
  // over?") without needing to dig through DevTools. Bundled Freedoom and
  // the engine's own files are served by the page, so they're unaffected.

  $('resetBtn').addEventListener('click', () => {
    $('resetModal').classList.remove('hidden');
  });
  $('resetCancelBtn').addEventListener('click', () => {
    $('resetModal').classList.add('hidden');
  });
  $('resetConfirmBtn').addEventListener('click', async () => {
    $('resetConfirmBtn').disabled = true;
    $('resetConfirmBtn').textContent = 'Wiping…';
    try {
      // IDBFS uses IndexedDB databases named after the mount path, e.g.
      // "/wads" and "/home/web_user/.config". Nuke them explicitly.
      const dbs = ['/wads', '/home/web_user/.config'];
      for (const name of dbs) {
        await new Promise((resolve) => {
          const req = indexedDB.deleteDatabase(name);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        });
      }
      // Covered: Emscripten's EM_PRELOAD_FS cache + any /emscripten_fs_cache.
      // These aren't user data per se, but clearing them ensures a fully
      // fresh boot on next reload.
      try {
        const all = await indexedDB.databases ? indexedDB.databases() : [];
        for (const d of all) {
          if (d.name && (d.name.startsWith('/wads') || d.name.startsWith('/home'))) {
            await new Promise((resolve) => {
              const req = indexedDB.deleteDatabase(d.name);
              req.onsuccess = req.onerror = req.onblocked = () => resolve();
            });
          }
        }
      } catch (e) { /* indexedDB.databases() not supported in all browsers */ }

      $('resetModal').classList.add('hidden');
      setStatus('Data wiped. Reloading…');
      setTimeout(() => location.reload(), 400);
    } catch (e) {
      console.error('reset failed', e);
      $('resetConfirmBtn').textContent = 'Failed — check console';
    }
  });

  // ---- Canvas interactions ----------------------------------------------
  //
  // Pointer lock: requested on click once the engine is running. Without
  // it, mouse look doesn't behave because DOM mouse events are bounded by
  // the window.
  //
  // NOTE: Do NOT assign canvas.width/height here. CSS (width:100vw;
  // height:100vh) controls the visible box; SDL's Emscripten resize
  // callback (sdlglvideo.cpp) owns the drawing buffer. Two writers
  // produced a clipping bug in Chrome/Brave with DevTools docked — this
  // handler would set canvas.width = window.innerWidth at a moment when
  // the CSS-computed clientWidth was smaller, pushing the HUD off-screen
  // until a menu-triggered resize resynced.

  // The GPU process reset or reclaimed the context (driver crash, memory
  // pressure). WebGL state can't be rebuilt in place, so offer a reload.
  $('canvas').addEventListener('webglcontextlost', () => {
    if (!state.engineRunning || state.exited) return;
    syncSavesToIDB();
    showExitPanel(-1, 'The browser lost the graphics context (GPU reset or out of video memory). Relaunch to continue.');
  });

  $('canvas').addEventListener('click', () => {
    if (!state.launched || state.exited) return;
    if (document.pointerLockElement === $('canvas')) return;
    if ($('canvas').requestPointerLock) $('canvas').requestPointerLock();
  });

  // Ask for raw mouse movement on every pointer lock, including the ones
  // SDL requests, so OS pointer acceleration doesn't skew aiming the way
  // native raw input avoids. Browsers that can't provide it reject the
  // option, and we lock without it.
  (function rawPointerLock() {
    const canvas = $('canvas');
    const orig = canvas.requestPointerLock;
    if (!orig) return;
    canvas.requestPointerLock = function (options) {
      const result = orig.call(this, Object.assign({ unadjustedMovement: true }, options));
      if (result && typeof result.catch === 'function') {
        return result.catch((e) => {
          if (e && e.name === 'NotSupportedError') return orig.call(this, options);
          throw e;
        });
      }
      return result;
    };
  })();

  // ---- Main-thread stall monitor ----------------------------------------
  //
  // Schedules itself every 50 ms via setTimeout and logs whenever the
  // actual interval exceeds 150 ms — i.e. the main thread was blocked >
  // 100 ms. Any stall > AL.QUEUE_LOOKAHEAD (3 s, set by oalsound.cpp)
  // drains Web Audio and produces audible gaps in music. This gives us
  // the actual stall distribution so we can choose between bigger lookahead,
  // less main-thread work, or AudioWorklet routing.

  (function startStallMonitor() {
    let last = performance.now();
    let worstInWindow = 0;
    let windowStart = last;
    let stallCount = 0;
    function tick() {
      const now = performance.now();
      const delta = now - last;
      last = now;
      if (delta > 150) {
        stallCount++;
        worstInWindow = Math.max(worstInWindow, delta);
        if (stallCount <= 20 || stallCount % 20 === 0) {
          console.warn('[stall-mon] main-thread blocked for ' + delta.toFixed(0) +
                       ' ms (stall #' + stallCount + ')');
        }
      }
      if (now - windowStart >= 5000) {
        if (worstInWindow > 0) {
          console.log('[stall-mon] last 5s — worst stall ' +
                      worstInWindow.toFixed(0) + ' ms, total stalls observed: ' + stallCount);
        }
        worstInWindow = 0;
        windowStart = now;
      }
      setTimeout(tick, 50);
    }
    setTimeout(tick, 50);
  })();

  // ---- Auto-launch (URL params or server boot.json) ------------------------
  //
  // A valid `?iwad=…` in the query string skips the picker UI and drops
  // straight into the boot flow. Terminal shortcuts / external pages can
  // link here directly:
  //
  //   https://your-host/?iwad=freedoom1.wad&warp=1,1
  //   https://your-host/?iwad=doom.wad&warp=1,1&skill=4
  //
  // When the URL doesn't name an IWAD, the loader asks the server for a
  // default launch config (private/boot.json — see loadBootConfig). This is
  // how a kiosk-style deployment boots its game on a bare visit to `/`.
  //
  // If the iwad isn't bundled, hasn't been uploaded, and isn't side-loaded
  // on the server, writeUserFiles throws and bootEngine's catch restores
  // the picker with an error message — so a stale link recovers gracefully.
  (async () => {
    // Engine threads need SharedArrayBuffer, which only exists on a
    // cross-origin isolated page. Without it the engine fails deep inside
    // startup, so stop here with the actual cause.
    if (!window.crossOriginIsolated) {
      setStatus('This page is not cross-origin isolated, so the engine cannot start. ' +
                'It must be served over HTTPS (or localhost) with the COOP and COEP headers.');
      Module.setStatus = () => {}; // keep the runtime's progress text from replacing it
      $('launchBtn').disabled = true;
      $('useFreedoomBtn').disabled = true;
      state.launched = true; // block the Launch button and auto-launch
      return;
    }

    let source = 'URL';
    if (!launcherArgs.iwad) {
      const boot = await loadBootConfig();
      if (boot && boot.iwad) {
        // nomelt is presentation, not launch identity — an embedder's
        // ?nomelt=1 must keep working on a boot.json deployment.
        boot.nomelt = boot.nomelt || launcherArgs.nomelt;
        launcherArgs = boot;
        source = 'boot.json';
      }
    }
    if (!launcherArgs.iwad) return; // no auto-launch — picker UI as usual
    if (state.launched) return;     // user beat the boot.json fetch to Launch

    const iwadLower = launcherArgs.iwad.toLowerCase();
    if (BUNDLED_IWADS.has(iwadLower)) {
      state.iwad = { name: iwadLower, data: null, bundled: iwadLower };
    } else {
      state.iwad = { name: launcherArgs.iwad, persisted: true };
    }
    for (const f of launcherArgs.files) {
      state.mods.push({ name: f, persisted: true });
    }
    state.launched = true;
    console.log(`[launcher] auto-launch from ${source}:`, launcherArgs);
    setStatus(`Auto-launching from ${source}…`);
    if (Module && Module.calledRun) {
      bootEngine();
    } else {
      Module.onRuntimeInitialized = bootEngine;
    }
  })();

})();
