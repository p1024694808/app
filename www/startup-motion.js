const STORAGE_KEY = 'buick_startup_motion_v1';
const DEFAULTS = { opening: true, openingSeconds: 5, vehicle: true, vehicleSeconds: 3.8, sound: false };

function duration(value, fallback) {
  return Number.isFinite(value) ? Math.min(10, Math.max(0.5, value)) : fallback;
}

export function configureStartupMotion(video) {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {}
  const settings = {
    opening: typeof saved?.opening === 'boolean' ? saved.opening : DEFAULTS.opening,
    openingSeconds: duration(saved?.openingSeconds, DEFAULTS.openingSeconds),
    vehicle: typeof saved?.vehicle === 'boolean' ? saved.vehicle : DEFAULTS.vehicle,
    vehicleSeconds: duration(
      !saved?.pacingVersion && saved?.vehicleSeconds === 2.4 ? undefined : saved?.vehicleSeconds,
      DEFAULTS.vehicleSeconds,
    ),
    sound: saved?.sound === true,
  };

  const controls = {
    opening: document.querySelector('#startupOpening'),
    openingSeconds: document.querySelector('#startupOpeningSeconds'),
    vehicle: document.querySelector('#startupVehicle'),
    vehicleSeconds: document.querySelector('#startupVehicleSeconds'),
    sound: document.querySelector('#startupOpeningSound'),
  };
  function updateControls() {
    for (const [name, input] of Object.entries(controls)) {
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = settings[name];
      else input.value = String(settings[name]);
    }
    if (controls.openingSeconds) controls.openingSeconds.disabled = !settings.opening;
    if (controls.sound) controls.sound.disabled = !settings.opening;
    if (controls.vehicleSeconds) controls.vehicleSeconds.disabled = !settings.vehicle;
  }
  updateControls();
  for (const [name, input] of Object.entries(controls)) {
    input?.addEventListener('change', () => {
      settings[name] = input.type === 'checkbox'
        ? input.checked
        : duration(input.valueAsNumber, DEFAULTS[name]);
      updateControls();
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...settings, pacingVersion: 1 })); } catch {}
    });
  }

  const opening = settings.opening && video ? playOpening(video, settings) : Promise.resolve();
  return { opening, vehicleMs: settings.vehicle ? settings.vehicleSeconds * 1000 : 0 };
}

function playOpening(video, { openingSeconds, sound }) {
  return new Promise(resolve => {
    let finished = false;
    let deadline = setTimeout(finish, 1800);
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('ended', finish);
      video.removeEventListener('error', finish);
      video.pause();
      resolve();
    }
    function showFrame() {
      if (!finished) video.classList.add('has-frame');
    }
    function onPlaying() {
      if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(showFrame);
      else showFrame();
      clearTimeout(deadline);
      deadline = setTimeout(finish, openingSeconds * 1000 + 250);
    }
    video.addEventListener('playing', onPlaying, { once: true });
    video.addEventListener('ended', finish, { once: true });
    video.addEventListener('error', finish, { once: true });
    video.muted = !sound;
    video.defaultPlaybackRate = 5 / openingSeconds;
    video.playbackRate = video.defaultPlaybackRate;
    video.src = new URL('startup-opening.mp4', document.baseURI).href;
    video.play().catch(() => {
      if (finished) return;
      if (video.muted) return finish();
      video.muted = true;
      return video.play().catch(finish);
    });
  });
}
