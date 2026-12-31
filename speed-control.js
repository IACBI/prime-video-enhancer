(function pvscBoot() {
  // ═══════════════════════════════════════════════════════════════════════════
  //  Prime Video Speed & Subtitle Controller
  //
  //  One script, two hosts: a C# console app that drives Edge over CDP, and a
  //  Flutter/InAppWebView Android app. `mobile/assets/speed-control.js` must
  //  stay byte-identical to this file.
  //
  //  Layers, in order:
  //    1. Constants          6. Subtitles
  //    2. Install guard      7. Panel styles
  //    3. Platform           8. Panel DOM
  //    4. Settings           9. Scheduler & lifecycle
  //    5. Playback / ads
  // ═══════════════════════════════════════════════════════════════════════════

  // A document-start injection (the Android host, or CDP's script-on-new-document)
  // can run before the parser has created <html>, and every install step below
  // appends to it. Wait for it rather than throwing and leaving the page without
  // a controller until some later injection happens to succeed.
  if (!document.documentElement) {
    const waitForDocument = new MutationObserver(() => {
      if (!document.documentElement) return;
      waitForDocument.disconnect();
      pvscBoot();
    });
    waitForDocument.observe(document, { childList: true });
    return "deferred";
  }

  // ── 1. Constants ───────────────────────────────────────────────────────────

  const VERSION = "3.8.1";

  const ROOT_ID = "pvsc-root";
  const STYLE_ID = "pvsc-style";
  const PANEL_ID = "pvsc-panel";
  const SUBTITLE_STYLE_ID = "pvsc-subtitle-style";
  const AD_SHIELD_STYLE_ID = "pvsc-ad-shield-style";
  const AD_COVER_ID = "pvsc-ad-freeze-canvas";

  const STORAGE_KEY = "primeVideoSpeedControl.speed";
  const POSITION_KEY = "primeVideoSpeedControl.position";
  const SUBTITLE_STORAGE_KEY = "primeVideoSpeedControl.subtitleColor";
  const SUBTITLE_ENABLED_KEY = "primeVideoSpeedControl.subtitleEnabled";
  const SUBTITLE_SIZE_KEY = "primeVideoSpeedControl.subtitleSize";
  const SUBTITLE_BG_KEY = "primeVideoSpeedControl.subtitleBg";
  const PRESERVE_PITCH_KEY = "primeVideoSpeedControl.preservesPitch";
  const ADS_BLOCKED_KEY = "primeVideoSpeedControl.adsBlockedCount";
  const ADS_SAVED_SEC_KEY = "primeVideoSpeedControl.adsTimeSavedSecs";
  const SPEED_SAVED_SEC_KEY = "primeVideoSpeedControl.speedTimeSavedSecs";
  const AUTO_SKIP_KEY = "primeVideoSpeedControl.autoSkip";
  const SUBTITLE_LIFT_KEY = "primeVideoSpeedControl.subtitleLift";
  const THEME_KEY = "primeVideoSpeedControl.theme";
  const TITLE_SPEEDS_KEY = "primeVideoSpeedControl.titleSpeeds";

  // Prime Video (and the Amazon storefronts that host it) address a title as
  // /detail/<10 character id>/..., on the page that also holds the player.
  const TITLE_PATH_RE = /\/detail\/([A-Z0-9]{10})(?:\/|$)/i;

  // Titles whose speed is remembered. Oldest are forgotten first.
  const MAX_TITLE_SPEEDS = 100;

  // Marks the long-lived container Prime renders subtitles into. The stylesheet
  // targets its descendants, so a cue inserted later is styled during style
  // resolution — before its first paint — with no JavaScript in the path.
  const SUB_ROOT_ATTR = "data-pvsc-sub-root";
  // Fallback for players that rebuild the container itself on every cue. Stamped
  // from the MutationObserver callback, which still runs before the next paint.
  const SUB_CUE_ATTR = "data-pvsc-sub-cue";

  // The .atvwebplayersdk-* classes come from the desktop web player. Prime
  // Video serves a different player build to mobile UAs, so generic fallbacks
  // are needed or subtitle styling silently does nothing on a phone. The
  // geometry filter in findSubtitleTextElements (bottom 55% of the video,
  // height under 30%) is what keeps the loose matches from grabbing UI chrome.
  const SUBTITLE_TEXT_SELECTOR = [
    ".atvwebplayersdk-subtitle-text",
    ".atvwebplayersdk-captions-text",
    ".timedText",
    "[class*='subtitle' i]",
    "[class*='caption' i]",
    "[class*='timedtext' i]",
    "[class*='timed-text' i]"
  ].join(", ");

  // Anything in this list disqualifies an element from being treated as a
  // subtitle container. Without it a full-bleed overlay that happens to hold
  // both the captions and the episode title would get stamped, and the title
  // would be restyled along with the dialogue.
  const SUBTITLE_CHROME_SELECTOR =
    "button, [role='button'], input, select, textarea, video, img, svg, [class*='title' i]";

  const MIN_SPEED = 0.25;
  const MAX_SPEED = 4;
  const STEP = 0.1;
  const DEFAULT_SPEED = 1;
  const PRESET_SPEEDS = [0.5, 1, 1.25, 1.5, 1.75, 2];

  const DEFAULT_SUBTITLE_COLOR = "#FFCC00";
  const PRESET_COLORS = [
    { id: "yellow", hex: "#FFCC00" },
    { id: "cream", hex: "#FFE8B8" },
    { id: "white", hex: "#FFFFFF" },
    { id: "green", hex: "#8BE59B" },
    { id: "cyan", hex: "#7FE3EC" },
  ];
  // Presets of earlier versions, mapped to the one that took their place, so a
  // saved choice stays selected in the panel.
  const REPLACED_COLORS = { "#FFD700": "#FFCC00", "#00FF66": "#8BE59B", "#00FFFF": "#7FE3EC" };

  // Panel themes; the first is the default. `track` draws the outline of a
  // switch that is off. The headless test holds every theme to WCAG contrast:
  // 4.5:1 for text on any surface it is used on, 3:1 for control outlines.
  const THEMES = [
    { id: "amber", colors: {
      surface: "#191613", raised: "#26221E", hover: "#332E28", press: "#403A33",
      line: "rgba(255, 240, 214, 0.14)", text: "#ECE7DF", dim: "#B0A99D", track: "#867F74",
      accent: "#F2C14E", "on-accent": "#221A06", scheme: "dark" } },
    { id: "harbor", colors: {
      surface: "#101B27", raised: "#1A2938", hover: "#233649", press: "#2D4358",
      line: "rgba(200, 225, 255, 0.15)", text: "#E3EBF3", dim: "#A0B2C4", track: "#6F859B",
      accent: "#7CC0EA", "on-accent": "#0A1925", scheme: "dark" } },
    { id: "velvet", colors: {
      surface: "#20131B", raised: "#2F1E28", hover: "#3D2834", press: "#4B3241",
      line: "rgba(255, 215, 230, 0.15)", text: "#F1E6EA", dim: "#C3A9B4", track: "#957583",
      accent: "#EDA0AF", "on-accent": "#2C1018", scheme: "dark" } },
    { id: "forest", colors: {
      surface: "#111C17", raised: "#1C2B23", hover: "#27392F", press: "#32473B",
      line: "rgba(215, 255, 230, 0.14)", text: "#E4EEE7", dim: "#A3B9AB", track: "#6B8575",
      accent: "#93CFA6", "on-accent": "#0C1E14", scheme: "dark" } },
    { id: "daylight", colors: {
      surface: "#E4E8EB", raised: "#F3F5F6", hover: "#FBFCFC", press: "#CDD5DB",
      line: "rgba(20, 35, 50, 0.18)", text: "#1D262E", dim: "#4C5A66", track: "#6B7985",
      accent: "#1D5F8C", "on-accent": "#FFFFFF", scheme: "light" } }
  ];

  const MIN_SUBTITLE_SIZE = 50;
  const MAX_SUBTITLE_SIZE = 400;

  // How far captions can be raised, as a percentage of the picture's height.
  const MAX_SUBTITLE_LIFT = 40;

  // Sleep timer choices in minutes; 0 is "off".
  const SLEEP_PRESETS_MIN = [0, 15, 30, 45, 60, 90];

  // Subtitle height as a fraction of the *video's* rendered height, at the 100%
  // setting. Roughly the CEA-708 / BBC guideline. Deliberately not vh: in
  // landscape on a phone 1vh is ~3.6px, so a vh-based default rendered at ~10px
  // — and every vh value jumped whenever the host resized the WebView for
  // fullscreen. Video height tracks the picture, which is what the number means.
  const SUBTITLE_HEIGHT_RATIO = 0.045;
  const SUBTITLE_MIN_PX = 12;
  const SUBTITLE_MAX_PX = 72;

  // How long "no ad detected" must hold before ad-mode is exited. Wall-clock,
  // not a tick count: the scheduler below changes rate with playback state, and
  // a tick count would silently mean something different at each rate. A single
  // missed detection (Prime re-rendering the indicator during an ad-to-content
  // transition) would otherwise unmute/un-freeze early and immediately
  // re-trigger ad-mode, producing an audible flicker at ad boundaries.
  const AD_END_CONFIRM_MS = 400;

  // Safety valve: real Amazon Prime Video ad breaks don't run this long. If the
  // shield has been continuously engaged (muted, hyper-speed, video hidden) for longer
  // than this, it's almost certainly a stuck or false detection rather than a
  // real ad, so playback is forcibly handed back to the user instead of racing
  // through the rest of the episode at ad speed behind a black cover.
  const AD_MAX_DURATION_MS = 45000;

  // After the safety valve force-exits ad mode, suppress re-engaging the visual
  // shield for this long. Without a cooldown, a persistently-matching element
  // (a stuck indicator, or UI we misclassify) re-engages ad mode on the very
  // next tick after the valve fires, turning one false positive into an
  // endless loop of black-screen/hyper-speed windows. Skip-button clicking and the
  // network-level blocker stay active during the cooldown, so real ads are
  // still handled — only the mute/hide/hyper-speed shield is suppressed.
  const AD_COOLDOWN_AFTER_VALVE_MS = 120000;

  // Scheduler cadence. Idle playback only needs to notice an ad *starting*, and
  // the MutationObserver already covers that within a frame; the timer is a
  // safety net. Inside an ad the latency is multiplied by the ad speed, so a
  // second of lag would skip half a minute of episode — hence the fast rate.
  const TICK_IDLE_MS = 1000;
  const TICK_AD_MS = 100;

  const AUTO_SKIP_SELECTOR = [
    ".atvwebplayersdk-skip-button",
    ".atvwebplayersdk-next-episode",
    "[class*='skip-intro' i]",
    "[class*='skipIntro' i]",
    "[class*='next-episode' i]",
    "[class*='nextEpisode' i]",
    "[class*='skip-recap' i]",
    "[class*='skipRecap' i]",
    "[data-testid*='skip-intro' i]",
    "[data-testid*='next-episode' i]"
  ].join(", ");

  // Amazon's class names are English in every region, but the accessible labels
  // follow the account language, so the label matches cover the languages Prime
  // Video ships in.
  const AD_SKIP_LABELS = [
    "skip ad", "reklamı atla", "reklamı geç", "werbung überspringen", "passer la publicité",
    "omitir anuncio", "saltar anuncio", "salta annuncio", "pular anúncio", "advertentie overslaan"
  ];
  const AD_SKIP_BUTTON_SELECTOR = [
    ".atvwebplayersdk-ad-skip-button",
    "[class*='adSkipButton' i]",
    "[class*='ad-skip-button' i]",
    ...AD_SKIP_LABELS.map((label) => `[aria-label*='${label}' i]`),
    "div[class*='ad-skip' i]"
  ].join(", ");
  // Generic "skip" controls. Only clicked while an ad is showing: outside one they
  // match ordinary player buttons such as "skip forward 10 seconds".
  const GENERIC_SKIP_BUTTON_SELECTOR = [
    "skip", "atla", "überspringen", "passer", "omitir", "saltar", "salta", "pular", "overslaan"
  ].map((word) => `button[title*='${word}' i]`).concat("[data-testid*='skip' i]").join(", ");

  // Note: .atvwebplayersdk-ad-resume-message is intentionally excluded here. It
  // appears once the ad break has ENDED and real content is resuming, so treating
  // it as an "ad still active" signal (as before) kept the video muted/ad-speed/
  // frozen for the first few seconds of real content.
  const AD_INDICATOR_SELECTOR = [
    ".atvwebplayersdk-ad-timer-countdown",
    ".atvwebplayersdk-ad-timer",
    ".atvwebplayersdk-ad-timer-text",
    ".atvwebplayersdk-ad-timer-remaining-time",
    ".atvwebplayersdk-ad-indicator",
    ".atvwebplayersdk-adbreak-indicator",
    "[class*='adIndicator' i]",
    "[class*='adBreak' i]",
    "[class*='adTimer' i]",
    "[class*='adCountdown' i]",
    "[class*='ad-timer' i]",
    "[class*='ad-break' i]",
    "[class*='ad-countdown' i]",
    "[data-testid*='ad-indicator' i]",
    "[data-testid*='ad-break' i]",
    "[data-testid*='ad-timer' i]",
    "[data-testid*='ad-countdown' i]",
    ".ad-timer",
    ".ad-countdown",
    ".ad-break-container"
  ].join(", ");

  // ── 2. Install guard ───────────────────────────────────────────────────────

  const previousControl = window.__primeVideoSpeedControl;
  if (previousControl?.installed) {
    if (previousControl.version === VERSION) {
      previousControl.refresh();
      previousControl.applySpeed();
      previousControl.applySubtitleStyles();
      previousControl.checkAndHandleAds();
      return "already-installed";
    }
    previousControl.destroy?.();
  }

  // ── 3. Platform ────────────────────────────────────────────────────────────

  // Kept in lockstep with the CSS breakpoints below. They used to disagree —
  // the CSS included a width clause and the JS did not — so a narrow desktop
  // window got the touch layout with desktop positioning logic driving it.
  const TOUCH_QUERY = "(pointer: coarse), (hover: none), (max-width: 768px)";
  const LANDSCAPE_QUERY = "(orientation: landscape)";

  function matchQuery(query) {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return false;
    }
  }

  // Only the touch/desktop split needs to be tracked in JS — it decides default
  // placement. Orientation is watched too, but purely so a rotation re-runs the
  // reflow; the layout itself is the stylesheet's business.
  let isTouch = matchQuery(TOUCH_QUERY);

  // ── Language ───────────────────────────────────────────────────────────────

  // The panel follows the page's language where it has one, and reads English
  // everywhere else. Only wording lives here; layout is the stylesheet's business.
  const STRINGS = {
    en: {
      launcherTitle: "Playback speed and subtitle controls",
      panelLabel: "Prime Video speed and subtitle controls",
      speed: "Speed",
      slower: "Slower",
      faster: "Faster",
      timesSpeed: (value) => `${value} times speed`,
      subtitles: "Subtitles",
      toggleSubtitles: "Toggle subtitle styling",
      on: "On",
      off: "Off",
      size: "Size",
      sizeLabel: "Subtitle size, percent",
      smaller: "Smaller subtitles",
      larger: "Larger subtitles",
      backdrop: "Backdrop",
      backdropLabel: "Subtitle backdrop",
      shadow: "Soft",
      solid: "Solid",
      none: "None",
      raise: "Raise",
      raiseLabel: "Raise subtitles, percent of the picture height",
      raiseLess: "Lower subtitles",
      raiseMore: "Raise subtitles",
      pitch: "Natural voices",
      pitchHint: "Keep voices at natural pitch. Turning this off makes speed changes smoother.",
      togglePitch: "Toggle pitch correction",
      autoSkip: "Auto-skip",
      autoSkipHint: "Press Skip intro and Next episode for you when Prime offers them.",
      toggleAutoSkip: "Toggle automatic skipping",
      sleep: "Sleep timer",
      sleepHint: "Pause playback after a set time.",
      sleepLabel: "Sleep timer",
      theme: "Theme",
      themes: { amber: "Amber", harbor: "Harbour", velvet: "Velvet", forest: "Forest", daylight: "Daylight" },
      skipIntro: "Skip intro",
      skipIntroHint: "Available when Prime Video shows a skip button.",
      skippingAd: "Skipping an ad",
      adsBlocked: (count, minutes, unit) => `${count} ads blocked, ${minutes}${unit} saved`,
      speedSaved: (duration) => `${duration} saved by speed`,
      units: { h: "h", m: "m", s: "s" },
      colors: { yellow: "Yellow", cream: "Cream", white: "White", green: "Green", cyan: "Cyan" }
    },
    tr: {
      launcherTitle: "Oynatma hızı ve altyazı kontrolleri",
      panelLabel: "Prime Video hız ve altyazı kontrolleri",
      speed: "Hız",
      slower: "Yavaşlat",
      faster: "Hızlandır",
      timesSpeed: (value) => `${value} kat hız`,
      subtitles: "Altyazı",
      toggleSubtitles: "Altyazı stilini aç/kapat",
      on: "Açık",
      off: "Kapalı",
      size: "Boyut",
      sizeLabel: "Altyazı boyutu, yüzde",
      smaller: "Altyazıyı küçült",
      larger: "Altyazıyı büyüt",
      backdrop: "Arka plan",
      backdropLabel: "Altyazı arka planı",
      shadow: "Hafif",
      solid: "Dolu",
      none: "Yok",
      raise: "Yükseklik",
      raiseLabel: "Altyazıyı yükselt, görüntü yüksekliğinin yüzdesi",
      raiseLess: "Altyazıyı indir",
      raiseMore: "Altyazıyı yükselt",
      pitch: "Doğal ses",
      pitchHint: "Sesler doğal tonunda kalsın. Kapatmak hız değişimlerini daha akıcı yapar.",
      togglePitch: "Doğal ses tonunu aç/kapat",
      autoSkip: "Otomatik atla",
      autoSkipHint: "Prime Girişi Atla / Sonraki Bölüm düğmesini gösterince sizin yerinize basar.",
      toggleAutoSkip: "Otomatik atlamayı aç/kapat",
      sleep: "Uyku zamanlayıcısı",
      sleepHint: "Belirli bir süre sonra oynatmayı duraklat.",
      sleepLabel: "Uyku zamanlayıcısı",
      theme: "Tema",
      themes: { amber: "Kehribar", harbor: "Liman", velvet: "Kadife", forest: "Orman", daylight: "Gündüz" },
      skipIntro: "Girişi atla",
      skipIntroHint: "Prime Video atlama düğmesini gösterdiğinde kullanılabilir.",
      skippingAd: "Reklam geçiliyor",
      adsBlocked: (count, minutes, unit) => `${count} reklam engellendi, ${minutes}${unit} kazanıldı`,
      speedSaved: (duration) => `Hızla ${duration} kazanıldı`,
      units: { h: " sa", m: " dk", s: " sn" },
      colors: { yellow: "Sarı", cream: "Krem", white: "Beyaz", green: "Yeşil", cyan: "Turkuaz" }
    }
  };

  function pickLanguage() {
    try {
      const tag = String(navigator.language || (navigator.languages && navigator.languages[0]) || "en");
      return tag.toLowerCase().startsWith("tr") ? "tr" : "en";
    } catch {
      return "en";
    }
  }

  const L = STRINGS[pickLanguage()];

  /** Compact "2h 5m" style duration, in the panel's language. */
  function formatDuration(totalSecs) {
    const secs = Math.max(0, Math.floor(totalSecs));
    if (secs < 60) return `${secs}${L.units.s}`;
    const minutes = Math.floor(secs / 60);
    if (minutes < 60) return `${minutes}${L.units.m}`;
    return `${Math.floor(minutes / 60)}${L.units.h} ${minutes % 60}${L.units.m}`;
  }

  const lifecycleController = new AbortController();
  const lifecycleSignal = lifecycleController.signal;

  // ── 4. Settings ────────────────────────────────────────────────────────────

  /**
   * Reads a setting, tolerating storage being unavailable.
   *
   * Touching localStorage throws outright on a document with an opaque origin,
   * and when the user or the embedder has blocked site data. These reads happen
   * at install time, so an unguarded one takes the whole script down with it and
   * the panel simply never appears.
   */
  function readStored(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  let speed = Number(readStored(STORAGE_KEY));
  if (!Number.isFinite(speed) || speed < MIN_SPEED || speed > MAX_SPEED) {
    speed = DEFAULT_SPEED;
  }

  // ── Speed per title ────────────────────────────────────────────────────────

  /** The id of the title the page is about, or "" away from a title page. */
  function currentTitleKey() {
    const match = TITLE_PATH_RE.exec(window.location.pathname);
    return match ? match[1].toUpperCase() : "";
  }

  /**
   * Reads the remembered speeds. A Map, not an object: ids that are all digits
   * are integer-like keys, which an object would reorder, and the order is what
   * decides which title is forgotten first.
   */
  function loadTitleSpeeds() {
    const speeds = new Map();
    try {
      for (const [key, value] of JSON.parse(readStored(TITLE_SPEEDS_KEY) || "[]")) {
        if (typeof key === "string" && Number.isFinite(value) && value >= MIN_SPEED && value <= MAX_SPEED) {
          speeds.set(key, value);
        }
      }
    } catch {
      // Corrupt or foreign data: start over rather than fail to install.
    }
    return speeds;
  }

  const titleSpeeds = loadTitleSpeeds();
  let lastTitleKey = currentTitleKey();

  // A title the viewer has set a speed for opens at that speed; anything else
  // keeps the speed they were last using, exactly as before. Only the value is
  // read here: nothing that touches the page can run this early.
  if (lastTitleKey && titleSpeeds.has(lastTitleKey)) {
    speed = titleSpeeds.get(lastTitleKey);
  }

  let subtitleColor = readStored(SUBTITLE_STORAGE_KEY) || DEFAULT_SUBTITLE_COLOR;
  if (!/^#[0-9A-Fa-f]{6}$/.test(subtitleColor)) {
    subtitleColor = DEFAULT_SUBTITLE_COLOR;
  }
  subtitleColor = REPLACED_COLORS[subtitleColor.toUpperCase()] || subtitleColor;

  let themeId = readStored(THEME_KEY);
  if (!THEMES.some((theme) => theme.id === themeId)) themeId = THEMES[0].id;

  let subtitleEnabled = readStored(SUBTITLE_ENABLED_KEY) !== "false";
  let subtitleSize = readStored(SUBTITLE_SIZE_KEY) || "150%";
  let subtitleBg = readStored(SUBTITLE_BG_KEY) || "shadow"; // transparent, shadow, solid
  let preservePitch = readStored(PRESERVE_PITCH_KEY) !== "false";

  // A corrupt value would parse to NaN, and NaN absorbs every later increment.
  let adsBlockedCount = parseInt(readStored(ADS_BLOCKED_KEY) || "0", 10) || 0;
  let adsTimeSavedSecs = parseInt(readStored(ADS_SAVED_SEC_KEY) || "0", 10) || 0;

  // Time not spent watching because the picture played faster than real time.
  // Kept fractional in memory and written out sparingly (see accountSpeedSavings).
  let speedSavedSecs = Math.max(0, parseInt(readStored(SPEED_SAVED_SEC_KEY) || "0", 10) || 0);

  let autoSkipEnabled = readStored(AUTO_SKIP_KEY) !== "false";

  function clampLift(value) {
    return Math.min(MAX_SUBTITLE_LIFT, Math.max(0, Math.round(Number(value) || 0)));
  }

  let subtitleLift = clampLift(parseInt(readStored(SUBTITLE_LIFT_KEY) || "0", 10));

  /**
   * Batches localStorage writes.
   *
   * setItem is synchronous and hits disk. Doing it inside a click handler, on
   * the same task as the playbackRate write, is a measurable stall on a low-end
   * phone — and holding "+" produces a burst of them. These are preferences, so
   * losing the last 300ms to a crash costs nothing.
   */
  const pendingWrites = new Map();
  let persistTimer = 0;

  function persist(key, value) {
    pendingWrites.set(key, value);
    if (persistTimer) return;
    persistTimer = window.setTimeout(flushPersist, 300);
  }

  function flushPersist() {
    window.clearTimeout(persistTimer);
    persistTimer = 0;
    for (const [key, value] of pendingWrites) {
      try {
        window.localStorage.setItem(key, value);
      } catch {}
    }
    pendingWrites.clear();
  }

  // Opening a title at its own speed makes that the speed in use, so the
  // "last used" value follows it here just as it does when the page moves to a
  // title later (see followTitle). Written now, not earlier, because persist()
  // needs the queue above.
  if (lastTitleKey && titleSpeeds.has(lastTitleKey)) {
    persist(STORAGE_KEY, String(speed));
  }

  // ── 5. Playback / ads ──────────────────────────────────────────────────────

  let attachedVideo = null;
  let hideTimer = 0;
  let isMenuOpen = false;
  let isDragging = false;
  let dragStarted = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let lastPointerX = 0;
  let lastPointerY = 0;

  // Chromium (Edge and Android WebView alike) accepts playbackRate up to 16 and
  // throws NotSupportedError above it. The shield used to ask for 30, so every
  // write threw: ads ran at the user's speed behind the cover, and the throw
  // cut each tick short before the ad-end check could run.
  const TARGET_AD_SPEED = 16;
  const FALLBACK_AD_SPEED = 8;
  let currentAdSpeed = TARGET_AD_SPEED;

  let isAdCurrentlyActive = false;
  let wasMutedBeforeAd = false;
  let firstNoAdAt = 0;
  let adModeStartedAt = 0;
  let adCooldownUntil = 0;
  let adHiddenVideo = null;
  // Every element the shield muted and sped up during this ad. The player can swap
  // elements in the middle of one and come back to the first later.
  const shieldedVideos = new Set();
  const handledAutoSkipButtons = new WeakSet();
  const handledAdSkipButtons = new WeakSet();

  // The ad indicators found by the last full check. Lets the observer ask
  // "does this changed element hold one?" with contains(), instead of searching
  // the element's whole subtree with AD_INDICATOR_SELECTOR - which on a player
  // container whose class flips with every overlay show/hide cost ~17ms each
  // time. An indicator that is new since that check arrives as an insertion,
  // which the observer still searches, and that search refreshes this list.
  let knownAdIndicators = [];

  // Guards against an unbounded rate-write fight with Amazon's own player SDK.
  // If the SDK insists on resetting the rate, re-asserting from `ratechange`
  // turns into a ping-pong at event rate — and every single toggle makes
  // Chromium resize the audio renderer's buffer, which is the pause the user
  // sees. Above the threshold we stop reacting to the event and let the slow
  // safety tick carry it instead.
  const MAX_REASSERTS_PER_SEC = 3;
  let reassertWindowStart = 0;
  let reassertCount = 0;
  let reassertSuspended = false;

  function clamp(value) {
    return Math.min(MAX_SPEED, Math.max(MIN_SPEED, value));
  }

  function format(value) {
    return `${value.toFixed(2).replace(/\.?0+$/, "")}x`;
  }

  function formatStop(value) {
    return value.toFixed(2).replace(/\.?0+$/, "");
  }

  function findVideo() {
    // Stay with the element we already own. Re-electing on every tick made two
    // consecutive ticks resolve to different <video> elements around ad/content
    // transitions, and the rate then landed on whichever won that tick.
    if (attachedVideo && attachedVideo.isConnected && (!attachedVideo.paused || isAdCurrentlyActive)) {
      return attachedVideo;
    }

    const videos = Array.from(document.querySelectorAll("video"));
    if (attachedVideo && attachedVideo.isConnected) {
      // Paused, and nothing says the player is done with it. Only give it up for
      // a video that is playing at least as large: the title that took over from
      // a preview, not a preview running beside a paused title.
      const area = (video) => {
        const rect = video.getBoundingClientRect();
        return rect.width * rect.height;
      };
      return videos.find((video) =>
        video !== attachedVideo && !video.paused && video.readyState >= 2
          && area(video) > 0 && area(video) >= area(attachedVideo)) || attachedVideo;
    }
    return (
      videos.find((video) => video.readyState > 0) ||
      videos.find((video) => video.currentSrc || video.src) ||
      videos[0] ||
      null
    );
  }

  /**
   * The single place playback rate is written.
   *
   * preservesPitch first: it selects which resampling path the audio renderer
   * uses, and changing it *after* the rate makes the renderer reconfigure a
   * second time, at the new rate.
   */
  function writeRate(video, rate) {
    if (!video) return;

    // Pitch correction is a time-stretcher running on the audio thread. At the
    // ad shield's 16x it cannot keep up on a low-end phone and stalls the whole
    // pipeline — and the video is muted during ad mode anyway, so there is
    // nothing to preserve.
    const pitch = isAdCurrentlyActive ? false : preservePitch;
    if ("preservesPitch" in video && video.preservesPitch !== pitch) {
      video.preservesPitch = pitch;
    }

    // A rejected rate must not abort the caller: the tick and the ad check both
    // run after a write and would silently stop working.
    try {
      if (video.playbackRate !== rate) video.playbackRate = rate;
    } catch {}
  }

  /**
   * Brings defaultPlaybackRate in line, away from the interaction path.
   *
   * It is worth setting — it is the value playbackRate returns to when the
   * player resets, so without it the speed can silently revert on a seek — but
   * it does not touch the audio renderer, and it still fires `ratechange`.
   * Writing it next to the rate therefore doubled the events Amazon's player
   * SDK sees for one tap while buying nothing. It rides the background tick
   * instead: one event on the path the user can feel, not two.
   */
  function alignDefaultRate(video, rate) {
    if (video && video.defaultPlaybackRate !== rate) {
      video.defaultPlaybackRate = rate;
    }
  }

  function targetRate() {
    // From the first check that misses the ad, not from the end of the confirmation
    // wait: at 16x those 400ms would run through six seconds of the episode.
    return isAdCurrentlyActive && !firstNoAdAt ? currentAdSpeed : speed;
  }

  /** True while the pipeline is in a state where writing the rate would extend a rebuffer. */
  function isRateWriteUnsafe(video) {
    return !video || video.seeking || video.readyState < 3;
  }

  function applySpeed(video = findVideo()) {
    if (!video) return;
    attachVideoListeners(video);
    if (isAdCurrentlyActive && video.muted !== true) video.muted = true;
    writeRate(video, targetRate());
  }

  function handleRateDrift() {
    const video = attachedVideo;
    if (!video || isRateWriteUnsafe(video)) return;
    if (video.playbackRate === targetRate()) return;

    const now = Date.now();
    if (now - reassertWindowStart > 1000) {
      reassertWindowStart = now;
      reassertCount = 0;
    }
    // Stays suspended until the video next becomes ready (handleVideoReady);
    // lifting it every second let the ping-pong resume at ~3 writes a second.
    if (reassertSuspended) return;

    reassertCount += 1;
    if (reassertCount > MAX_REASSERTS_PER_SEC) {
      if (!reassertSuspended) {
        reassertSuspended = true;
        console.warn("[pvsc] Playback rate is being reset faster than it can be re-applied; backing off to the safety tick.");
      }
      return;
    }

    writeRate(video, targetRate());
  }

  function handleVideoReady() {
    reassertSuspended = false;
    reassertCount = 0;
    const video = attachedVideo;
    if (video && !isRateWriteUnsafe(video)) {
      alignDefaultRate(video, targetRate());
      writeRate(video, targetRate());
    }
  }

  function handleAdStall() {
    if (isAdCurrentlyActive && currentAdSpeed > FALLBACK_AD_SPEED) {
      console.warn(`[pvsc] Ad playback stalled at ${TARGET_AD_SPEED}x, falling back to ${FALLBACK_AD_SPEED}x`);
      currentAdSpeed = FALLBACK_AD_SPEED;
      applySpeed();
    }
  }

  function handleVideoEmptied() {
    // Detached rather than just forgotten: if a different <video> is elected
    // next, this one's `waiting`/`stalled` would otherwise keep driving the ad
    // speed fallback for an element that is no longer the one playing.
    detachVideoListeners(attachedVideo);
    attachedVideo = null;
    subtitleRootChanged();
  }

  function handleVideoResize() {
    applySubtitleStyles(attachedVideo);
  }

  function detachVideoListeners(video) {
    if (!video) return;
    video.removeEventListener("play", showControls);
    video.removeEventListener("playing", showControls);
    video.removeEventListener("pause", showControls);
    video.removeEventListener("seeked", showControls);
    video.removeEventListener("ratechange", handleRateDrift);
    video.removeEventListener("loadedmetadata", handleVideoReady);
    video.removeEventListener("loadeddata", handleVideoReady);
    video.removeEventListener("canplay", handleVideoReady);
    video.removeEventListener("play", handleVideoReady);
    video.removeEventListener("seeked", handleVideoReady);
    video.removeEventListener("emptied", handleVideoEmptied);
    video.removeEventListener("waiting", handleAdStall);
    video.removeEventListener("stalled", handleAdStall);
    video.removeEventListener("resize", handleVideoResize);
    videoSizeObserver?.disconnect();
  }

  function attachVideoListeners(video) {
    if (!video || video === attachedVideo) {
      return;
    }
    if (attachedVideo) {
      detachVideoListeners(attachedVideo);
    }
    attachedVideo = video;
    attachedVideo.addEventListener("play", showControls, { passive: true });
    attachedVideo.addEventListener("playing", showControls, { passive: true });
    attachedVideo.addEventListener("pause", showControls, { passive: true });
    attachedVideo.addEventListener("seeked", showControls, { passive: true });
    // Deliberately NOT bound to timeupdate. It fires ~4x/s on the media hot
    // path, and each re-assert it triggered was another chance to collide with
    // the player SDK. The events below cover every point the rate can actually
    // be lost, and the safety tick covers the rest.
    attachedVideo.addEventListener("ratechange", handleRateDrift, { passive: true });
    attachedVideo.addEventListener("loadedmetadata", handleVideoReady, { passive: true });
    attachedVideo.addEventListener("loadeddata", handleVideoReady, { passive: true });
    attachedVideo.addEventListener("canplay", handleVideoReady, { passive: true });
    attachedVideo.addEventListener("play", handleVideoReady, { passive: true });
    attachedVideo.addEventListener("seeked", handleVideoReady, { passive: true });
    attachedVideo.addEventListener("emptied", handleVideoEmptied, { passive: true });
    attachedVideo.addEventListener("waiting", handleAdStall, { passive: true });
    attachedVideo.addEventListener("stalled", handleAdStall, { passive: true });
    // Fires when the intrinsic dimensions change, which moves the letterboxing
    // and therefore the picture height the subtitle size is derived from.
    attachedVideo.addEventListener("resize", handleVideoResize, { passive: true });

    observeVideoSize(attachedVideo);
    showControls();
  }

  function updateStatsDisplay() {
    setText(adsStat, L.adsBlocked(adsBlockedCount, Math.floor(adsTimeSavedSecs / 60), L.units.m));
    setText(speedStat, L.speedSaved(formatDuration(speedSavedSecs)));
  }

  // ── Time saved by speed ────────────────────────────────────────────────────

  let lastSavingsAt = 0;
  let lastSavingsPersistAt = 0;

  function persistSpeedSavings() {
    persist(SPEED_SAVED_SEC_KEY, String(Math.floor(speedSavedSecs)));
  }

  /**
   * Credits the time a faster-than-real-time picture saved since the last tick.
   *
   * Only real playback counts: a paused, seeking, buffering or ad-covered video
   * would credit time nobody was watching, and a gap far longer than a tick (a
   * suspended tab, a sleeping laptop) says nothing about what was played in it.
   * Slower-than-normal playback is not netted off; the figure is "time saved",
   * not "time difference".
   */
  function accountSpeedSavings(video) {
    const now = Date.now();
    const elapsed = lastSavingsAt ? now - lastSavingsAt : 0;
    lastSavingsAt = now;

    if (!video || elapsed <= 0 || elapsed > TICK_IDLE_MS * 3) return;
    if (video.paused || video.ended || video.seeking || video.readyState < 3 || isAdCurrentlyActive) return;

    const rate = video.playbackRate;
    if (!(rate > 1)) return;

    // One second at 2x covers two seconds of the title, so one second is saved.
    speedSavedSecs += (elapsed / 1000) * (rate - 1);

    // localStorage writes are disk writes; once every 15 seconds of watching is
    // plenty, and the unload paths flush whatever is still pending.
    if (now - lastSavingsPersistAt > 15000) {
      lastSavingsPersistAt = now;
      persistSpeedSavings();
    }
  }

  // ── Sleep timer ────────────────────────────────────────────────────────────

  let sleepPreset = 0;
  let sleepDeadline = 0;
  let sleepTimer = 0;

  function fireSleepTimer() {
    sleepTimer = 0;
    // An ad break is not the content the viewer asked to stop: wait it out, so the
    // timer pauses the episode rather than the ad shield's hidden playback.
    if (isAdCurrentlyActive) {
      sleepTimer = window.setTimeout(fireSleepTimer, TICK_IDLE_MS);
      return;
    }
    sleepPreset = 0;
    sleepDeadline = 0;
    for (const video of document.querySelectorAll("video")) {
      try {
        video.pause();
      } catch {}
    }
    scheduleUiSync();
    showControls();
  }

  /** Arms (or, with 0, cancels) the timer. Fractions of a minute are accepted. */
  function setSleepTimer(minutes) {
    window.clearTimeout(sleepTimer);
    sleepTimer = 0;
    sleepDeadline = 0;
    const ms = Number(minutes) * 60000;
    if (Number.isFinite(ms) && ms > 0) {
      sleepDeadline = Date.now() + ms;
      sleepTimer = window.setTimeout(fireSleepTimer, ms);
    } else {
      sleepPreset = 0;
    }
    scheduleUiSync();
  }

  function cycleSleepTimer() {
    const index = SLEEP_PRESETS_MIN.indexOf(sleepPreset);
    sleepPreset = SLEEP_PRESETS_MIN[(index + 1) % SLEEP_PRESETS_MIN.length];
    setSleepTimer(sleepPreset);
  }

  function sleepLabel() {
    if (!sleepDeadline) return L.off;
    const minutes = Math.max(1, Math.ceil((sleepDeadline - Date.now()) / 60000));
    return `${minutes}${L.units.m}`;
  }

  function incrementAdStats(count, secs) {
    adsBlockedCount += count;
    adsTimeSavedSecs += secs;
    persist(ADS_BLOCKED_KEY, String(adsBlockedCount));
    persist(ADS_SAVED_SEC_KEY, String(adsTimeSavedSecs));
    updateStatsDisplay();
  }

  function ensureAdShieldStyle() {
    if (document.getElementById(AD_SHIELD_STYLE_ID)) {
      return;
    }
    const style = document.createElement("style");
    style.id = AD_SHIELD_STYLE_ID;
    style.textContent = `
      .atvwebplayersdk-ad-indicator,
      .atvwebplayersdk-adbreak-indicator,
      .atvwebplayersdk-ad-timer,
      .atvwebplayersdk-ad-timer-countdown,
      .atvwebplayersdk-ad-timer-text,
      .atvwebplayersdk-ad-timer-ad-text,
      .atvwebplayersdk-ad-timer-remaining-time,
      .atvwebplayersdk-ad-resume-message,
      [class*="adIndicator" i],
      [class*="adBreak" i],
      [class*="adTimer" i],
      [class*="adCountdown" i],
      [class*="ad-timer" i],
      [class*="ad-break" i],
      [class*="ad-countdown" i],
      [data-testid*="ad-indicator" i],
      [data-testid*="ad-break" i],
      [data-testid*="ad-timer" i],
      [data-testid*="ad-countdown" i],
      .ad-timer,
      .ad-countdown,
      .ad-break-container,
      .dv-signup-button,
      [class*="dv-signup-button" i] {
        opacity: 0 !important;
        pointer-events: none !important;
      }
      #${AD_COVER_ID} {
        position: absolute !important;
        top: 0 !important;
        left: 0 !important;
        width: 100% !important;
        height: 100% !important;
        z-index: 2147483640 !important;
        pointer-events: none !important;
        background: #000 !important;
        display: grid !important;
        place-items: center !important;
        color: rgba(255, 255, 255, 0.6) !important;
        font: 400 15px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif !important;
      }
    `;
    document.documentElement.appendChild(style);
  }

  // Prime Video's <video> element is always DRM/EME-protected (Widevine), and
  // drawing a protected video frame onto a <canvas> (ctx.drawImage) throws a
  // SecurityError from a tainted-canvas check — every browser blocks exactly this
  // to prevent DRM bypass via screen capture. The previous implementation tried to
  // capture a real freeze-frame via canvas, which therefore failed silently on
  // every real ad (caught by an empty catch), leaving the video hidden
  // (opacity: 0) with nothing drawn over it — a black screen while the video kept
  // playing at hyper-speed underneath. A plain opaque cover element can't fail this way:
  // it doesn't touch the video's pixels at all, so it always renders.
  function showAdCover(video) {
    if (document.getElementById(AD_COVER_ID)) return; // Already showing
    const cover = document.createElement("div");
    cover.id = AD_COVER_ID;
    cover.textContent = L.skippingAd;
    const container = video.closest(".webPlayerSDKContainer, .atvwebplayersdk-player-container, #player, .player") || video.parentElement || document.body;
    container.appendChild(cover);
  }

  function removeAdCover() {
    const cover = document.getElementById(AD_COVER_ID);
    if (cover) cover.remove();
  }

  // "adbreak"/"adtimer" etc. cover tokens like Amazon's own
  // ".atvwebplayersdk-adbreak-indicator", where "ad" and "break" are fused with no
  // hyphen or camelCase boundary between them, so splitting alone wouldn't isolate
  // a standalone "ad" token for that one.
  const AD_WORD_TOKENS = new Set(["ad", "adbreak", "adtimer", "adindicator", "adcountdown"]);

  // A real Prime Video ad indicator always displays a live countdown — either a
  // clock ("0:27", "1:05") or a "27 s"/"27 sec"/"27 saniye" remaining-time label.
  // Requiring countdown-shaped text is what keeps a persistently-mounted shell
  // element (e.g. an "ad-break-container" that stays in the DOM between breaks
  // holding a static label or episode text) from engaging the shield on normal
  // content, which showed up to the user as a black screen with the episode
  // racing at ad speed underneath.
  //
  // A clock needs no translation. The seconds label does, so it lists the units
  // of the languages Prime Video ships in. The boundaries are lookarounds on
  // letters rather than \b, which only understands ASCII word characters.
  const COUNTDOWN_UNITS =
    "s|sn|sec|secs|second|seconds|saniye|sek|sekunde|sekunden|seg|segundo|segundos|seconde|secondes|secondi|сек|秒|초";
  const COUNTDOWN_TEXT_RE = new RegExp(
    `(\\d{1,2}:\\d{2})|((?<![\\p{L}\\d])\\d{1,3}\\s*(?:${COUNTDOWN_UNITS})(?![\\p{L}]))`, "iu");
  const COUNTDOWN_ZERO_RE = new RegExp(`^0{1,2}:00$|^0\\s*(?:${COUNTDOWN_UNITS})\\.?$`, "iu");

  // Splits a class/testid string into words on hyphens/underscores/whitespace and
  // camelCase boundaries, so "ad" can be matched as a whole word. This is what
  // makes the check below reject "loadTimer"/"threadIndicator"/"broadBreak"-style
  // unrelated UI (a plain substring match like [class*="adTimer" i] happily
  // matches those, since "ad" is just letters 3-4 of "load"/"thread"/"broad")
  // while still accepting "adTimer", "atvwebplayersdk-ad-timer", "myAdBreak", etc.
  function containsAdWord(str) {
    if (!str) return false;
    const tokens = str
      .split(/[-_\s]+|(?<=[a-z0-9])(?=[A-Z])/)
      .map((token) => token.toLowerCase());
    return tokens.some((token) => AD_WORD_TOKENS.has(token));
  }

  function isAdIndicatorActive(ind) {
    if (!ind || !document.body.contains(ind)) return false;
    const className = typeof ind.className === "string" ? ind.className : "";
    const testId = (ind.getAttribute && ind.getAttribute("data-testid")) || "";
    // The selector list that produces candidates for this function relies partly
    // on broad `[class*="ad..." i]`/`[data-testid*="ad-..." i]` substring
    // selectors (kept broad to catch Amazon renaming their specific classes).
    // Require "ad" to actually appear as a standalone word so unrelated
    // elements (a "loadTimer"/buffering spinner, a "threadIndicator", etc.)
    // that merely contain the letters "ad" don't get treated as real ad UI —
    // this was causing normal buffering/loading UI to trigger the ad shield
    // (mute + ad speed + hidden video) on ordinary episode playback.
    if (!containsAdWord(className) && !containsAdWord(testId)) {
      return false;
    }
    // Use getBoundingClientRect + getComputedStyle rather than offsetParent/clientWidth:
    // offsetParent is null for position:fixed elements even when they're genuinely
    // visible, which previously caused false "hidden" results for such elements.
    // Note: intentionally does NOT check computed opacity — ensureAdShieldStyle()
    // cosmetically sets opacity:0 on these same selectors, which would otherwise make
    // every real ad indicator look "inactive" and disable ad detection entirely.
    const rect = ind.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return false;
    }
    const computed = window.getComputedStyle(ind);
    if (computed.display === "none" || computed.visibility === "hidden") {
      return false;
    }
    if (className.includes("atvwebplayersdk-element-off") || className.includes("atvwebplayersdk-visibility-hidden")) {
      return false;
    }
    const text = (ind.textContent || "").trim();
    if (!COUNTDOWN_TEXT_RE.test(text) || COUNTDOWN_ZERO_RE.test(text)) {
      return false;
    }
    return true;
  }

  function hideVideoForAd(video) {
    if (adHiddenVideo && adHiddenVideo !== video) {
      restoreHiddenVideos();
    }
    adHiddenVideo = video;
    video.dataset.pvscHidden = "1";
    video.style.opacity = "0";
  }

  // Restores every video element the shield ever hid, not just the one
  // findVideo() returns right now: Prime Video re-creates the <video> element on
  // some ad/content transitions, and restoring only the current element used to
  // leave the original one stuck at opacity:0 — a permanent black screen the
  // safety valve couldn't undo.
  function restoreHiddenVideos() {
    for (const el of document.querySelectorAll("video[data-pvsc-hidden]")) {
      el.style.opacity = "";
      delete el.dataset.pvscHidden;
    }
    if (adHiddenVideo) {
      adHiddenVideo.style.opacity = "";
      delete adHiddenVideo.dataset.pvscHidden;
      adHiddenVideo = null;
    }
  }

  function exitAdMode() {
    if (isAdCurrentlyActive && adModeStartedAt > 0) {
      const timeSpentAtAdSpeed = Date.now() - adModeStartedAt;
      const effectiveMultiplier = Math.max(1, currentAdSpeed - 1);
      const savedSecs = Math.max(1, Math.floor((timeSpentAtAdSpeed * effectiveMultiplier) / 1000));
      incrementAdStats(1, savedSecs);
    }
    isAdCurrentlyActive = false;
    currentAdSpeed = TARGET_AD_SPEED;
    firstNoAdAt = 0;
    adModeStartedAt = 0;
    restoreHiddenVideos();
    removeAdCover();
    for (const video of shieldedVideos) {
      video.muted = wasMutedBeforeAd;
      alignDefaultRate(video, speed);
      writeRate(video, speed);
    }
    shieldedVideos.clear();
    setTickRate(TICK_IDLE_MS);
  }

  function shieldVideo(video) {
    shieldedVideos.add(video);
    writeRate(video, currentAdSpeed);
    if (video.muted !== true) video.muted = true;
    if (video !== adHiddenVideo || video.style.opacity !== "0") hideVideoForAd(video);
    showAdCover(video);
    if (video.paused) {
      video.play()?.catch(() => {});
    }
  }

  // Matching the ad and skip selectors against a whole storefront page takes over
  // ten milliseconds, against the player next to nothing. So the player is searched
  // on every check and the rest of the page about once a second.
  const PAGE_SWEEP_MS = 900;
  let pageSweptAt = 0;

  /** Whether an ad is showing, looking first at the indicators already known. */
  function detectAd(scope) {
    knownAdIndicators = knownAdIndicators.filter((indicator) => indicator.isConnected);
    if (knownAdIndicators.some(isAdIndicatorActive)) return true;

    const search = (where) => {
      const found = [...where.querySelectorAll(AD_INDICATOR_SELECTOR)];
      knownAdIndicators = [...new Set([...knownAdIndicators, ...found])];
      return found.some(isAdIndicatorActive);
    };
    if (search(scope)) return true;
    // An ad is only declared over by the whole page.
    return isAdCurrentlyActive && scope !== document && search(document);
  }

  /** Presses each button once, leaving the panel's own controls alone. */
  function pressOnce(buttons, handled, onPressed) {
    for (const button of buttons) {
      if (handled.has(button) || root.contains(button) || button.disabled || !isVisible(button)) continue;
      try {
        button.click();
        handled.add(button);
        onPressed();
      } catch {}
    }
  }

  function checkAndHandleAds(video = findVideo()) {
    ensureAdShieldStyle();
    if (!video) {
      // The player took the video away in the middle of an ad.
      if (isAdCurrentlyActive) exitAdMode();
      return;
    }

    let scope = document;
    if (Date.now() - pageSweptAt >= PAGE_SWEEP_MS || !currentObservedContainer?.isConnected) {
      pageSweptAt = Date.now();
    } else {
      scope = currentObservedContainer;
    }

    // Off means the buttons are left for the viewer, and nothing is scanned for them.
    if (autoSkipEnabled) {
      pressOnce(scope.querySelectorAll(AUTO_SKIP_SELECTOR), handledAutoSkipButtons,
        () => console.log("[pvsc] Auto-skipped intro/outro!"));
    }

    const adDetected = detectAd(scope);
    if (adDetected) {
      firstNoAdAt = 0;
    }

    if (adDetected && !isAdCurrentlyActive && Date.now() >= adCooldownUntil) {
      isAdCurrentlyActive = true;
      currentAdSpeed = TARGET_AD_SPEED;
      adModeStartedAt = Date.now();
      wasMutedBeforeAd = video.muted;
      shieldVideo(video);
      setTickRate(TICK_AD_MS);
    }

    const skipSelector = isAdCurrentlyActive
      ? `${AD_SKIP_BUTTON_SELECTOR}, ${GENERIC_SKIP_BUTTON_SELECTOR}`
      : AD_SKIP_BUTTON_SELECTOR;
    pressOnce([...scope.querySelectorAll(skipSelector)].filter((btn) => !btn.matches(AUTO_SKIP_SELECTOR)),
      handledAdSkipButtons,
      // Under the shield the ad is counted when it ends.
      () => { if (!isAdCurrentlyActive) incrementAdStats(1, 15); });

    if (!isAdCurrentlyActive) return;

    if (Date.now() - adModeStartedAt > AD_MAX_DURATION_MS) {
      adCooldownUntil = Date.now() + AD_COOLDOWN_AFTER_VALVE_MS;
      console.warn("[pvsc] Ad shield engaged for over " + AD_MAX_DURATION_MS / 1000 + "s — treating as stuck/false detection, restoring playback and suppressing the shield for " + AD_COOLDOWN_AFTER_VALVE_MS / 1000 + "s.");
      adModeStartedAt = 0; // a false detection, not an ad: keep it out of the stats
      exitAdMode();
      return;
    }

    if (adDetected) {
      shieldVideo(video);
    } else if (!firstNoAdAt) {
      // Require the negative to hold for a while before declaring the ad over,
      // to avoid flicker if an indicator element briefly disappears during
      // Prime Video's own re-render at the ad/content boundary. The cover and the
      // mute wait for that; the speed does not (see targetRate).
      firstNoAdAt = Date.now();
      writeRate(video, targetRate());
    } else if (Date.now() - firstNoAdAt >= AD_END_CONFIRM_MS) {
      exitAdMode();
    }
  }

  // ── 6. Subtitles ───────────────────────────────────────────────────────────

  // Everything visual lives in the stylesheet below and is parameterised by
  // custom properties. Two consequences, both of them the point:
  //
  //   * A cue element inserted by Prime matches the rule during style
  //     resolution, i.e. before its first paint. The previous design wrote
  //     inline styles from JavaScript *after* the element existed, which is
  //     structurally one frame too late — that frame is the white flash.
  //   * Changing a setting is one setProperty on <html>. No DOM walk, no
  //     per-element writes, nothing for the video to hitch on.
  let subtitleRoot = null;
  let subtitleCandidate = null;
  let candidateText = "";
  let candidateTurnovers = 0;
  let discoveryTimer = 0;
  let discoveryMisses = 0;
  let videoSizeObserver = null;

  function ensureSubtitleStyle() {
    let style = document.getElementById(SUBTITLE_STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = SUBTITLE_STYLE_ID;
      document.documentElement.appendChild(style);
    }

    // refresh() reaches here every idle tick, and assigning textContent replaces
    // the sheet and re-resolves style for the whole document even when the text
    // is identical. Only write when the rules actually differ.
    const writeRules = (css) => {
      if (style.textContent !== css) style.textContent = css;
    };

    if (!subtitleEnabled) {
      writeRules("");
      return;
    }

    // Raising is opt-in, so at zero the sheet carries no positioning rule at all
    // and Prime's own layout is untouched. It uses the standalone `translate`
    // property, which composes with whatever `transform` the player positions
    // captions with instead of replacing it, and it skips anything nested inside
    // an element that is already raised so the offset is never applied twice.
    const liftRule = subtitleLift > 0
      ? `[${SUB_ROOT_ATTR}],
      [${SUB_CUE_ATTR}]:not([${SUB_ROOT_ATTR}] *),
      .atvwebplayersdk-subtitle-text:not([${SUB_ROOT_ATTR}] *, [${SUB_CUE_ATTR}] *),
      .atvwebplayersdk-captions-text:not([${SUB_ROOT_ATTR}] *, [${SUB_CUE_ATTR}] *) {
        translate: 0 calc(var(--pvsc-sub-lift, 0px) * -1) !important;
      }`
      : "";

    // The var() fallbacks are load-bearing, not defensive noise: a custom
    // property that is unset or invalid makes the declaration invalid at
    // computed-value time, and the property then falls back to `inherit`
    // rather than to the previous cascade winner — i.e. silently to Amazon's
    // white. Never remove them.
    writeRules(`
      [${SUB_ROOT_ATTR}] :is(span, p, div):not(#${ROOT_ID} *),
      [${SUB_CUE_ATTR}], [${SUB_CUE_ATTR}] :is(span, p, div),
      .atvwebplayersdk-subtitle-text, .atvwebplayersdk-subtitle-text :is(span, p, div),
      .atvwebplayersdk-captions-text, .atvwebplayersdk-captions-text :is(span, p, div) {
        color: var(--pvsc-sub-color, ${DEFAULT_SUBTITLE_COLOR}) !important;
        font-size: var(--pvsc-sub-size, 24px) !important;
        font-weight: 700 !important;
        line-height: 1.35 !important;
        text-shadow: var(--pvsc-sub-shadow, none) !important;
        background-color: var(--pvsc-sub-bg, transparent) !important;
        padding: var(--pvsc-sub-pad, 0) !important;
        border-radius: var(--pvsc-sub-radius, 0) !important;
        -webkit-box-decoration-break: clone !important;
        box-decoration-break: clone !important;
        -webkit-text-size-adjust: 100% !important;
      }
      /* The background is a box property, so on nested spans it would paint
         twice and the padding would compound. Only the innermost element that
         actually holds text keeps the box; wrappers go transparent. */
      [${SUB_ROOT_ATTR}] :is(span, p, div):has(:is(span, p, div)),
      [${SUB_CUE_ATTR}]:has(:is(span, p, div)),
      [${SUB_CUE_ATTR}] :is(span, p, div):has(:is(span, p, div)),
      .atvwebplayersdk-subtitle-text:has(:is(span, p, div)),
      .atvwebplayersdk-captions-text:has(:is(span, p, div)) {
        background-color: transparent !important;
        padding: 0 !important;
        border-radius: 0 !important;
        text-shadow: none !important;
      }
      /* Kept for any build that renders captions as native TextTracks rather
         than DOM elements. Not the primary path — Prime does not use it. */
      video::cue {
        color: var(--pvsc-sub-color, ${DEFAULT_SUBTITLE_COLOR}) !important;
        font-size: var(--pvsc-sub-size, 24px) !important;
        font-weight: 700 !important;
        background-color: var(--pvsc-sub-bg, transparent) !important;
        text-shadow: var(--pvsc-sub-shadow, none) !important;
      }
      ${liftRule}
    `);
  }

  /**
   * Height of the picture itself, which is not the height of the <video> box.
   *
   * Prime sizes the element to the player area and letterboxes the frame inside
   * it. In portrait that box is most of the screen while the picture is a strip
   * across the middle, so sizing subtitles against the element made them roughly
   * four times too large and they ran off the edge of the screen. Fitting the
   * intrinsic aspect ratio into the box gives the number the ratio actually
   * means.
   */
  function pictureHeight(video) {
    if (!video) return window.innerHeight;
    const rect = video.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return window.innerHeight;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
      const fitted = video.videoHeight * scale;
      if (fitted > 0) return fitted;
    }
    return rect.height;
  }

  /**
   * Converts the user's percentage into a pixel size derived from the picture's
   * rendered height, and pushes every subtitle token onto <html>.
   *
   * This is the whole "apply a subtitle setting" path. It is one style write on
   * a single element.
   */
  function applySubtitleStyles(video = findVideo()) {
    ensureSubtitleStyle();
    if (!subtitleEnabled) return;

    const pct = parseInt(subtitleSize, 10) || 150;
    const basis = pictureHeight(video);
    const sizePx = Math.round(Math.min(
      SUBTITLE_MAX_PX,
      Math.max(SUBTITLE_MIN_PX, basis * SUBTITLE_HEIGHT_RATIO * (pct / 100))
    ));

    const scale = Math.max(0.5, pct / 100);
    let bg;
    let shadow;
    let pad;
    let radius;
    if (subtitleBg === "solid") {
      bg = "rgba(0, 0, 0, 0.92)";
      shadow = `0 ${(1.5 * scale).toFixed(1)}px ${(3 * scale).toFixed(1)}px rgba(0, 0, 0, 0.8)`;
      pad = "0.12em 0.35em";
      radius = "4px";
    } else if (subtitleBg === "transparent") {
      bg = "transparent";
      // Without a plate behind it the text needs its own outline to stay
      // readable over bright frames.
      shadow = `-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 ${(2.5 * scale).toFixed(1)}px ${(4 * scale).toFixed(1)}px rgba(0,0,0,0.9)`;
      pad = "0";
      radius = "0";
    } else {
      bg = "rgba(0, 0, 0, 0.48)";
      shadow = `0 ${(1.5 * scale).toFixed(1)}px ${(3 * scale).toFixed(1)}px rgba(0, 0, 0, 0.8)`;
      pad = "0.12em 0.35em";
      radius = "4px";
    }

    const set = (name, value) => setToken(name, value, document.documentElement);
    set("--pvsc-sub-color", subtitleColor);
    set("--pvsc-sub-size", `${sizePx}px`);
    set("--pvsc-sub-bg", bg);
    set("--pvsc-sub-shadow", shadow);
    set("--pvsc-sub-pad", pad);
    set("--pvsc-sub-radius", radius);
    set("--pvsc-sub-lift", `${Math.round(basis * (subtitleLift / 100))}px`);
  }

  /**
   * Finds the elements currently holding subtitle text.
   *
   * Only used to *discover* the container now — not to style anything. It runs
   * on cue turnover rather than on a timer.
   */
  function findSubtitleTextElements(video) {
    if (!video) return new Set();
    const videoRect = video.getBoundingClientRect();
    if (videoRect.width <= 0 || videoRect.height <= 0) return new Set();

    // Measured on the mobile player: resting subtitles sit at ~0.83 of the
    // video height, but Prime lifts them to ~0.33 while the control overlay is
    // up, which a 0.45 cut-off dropped — styling visibly fell off every time
    // the controls appeared. The episode title, the one thing in this selector
    // that must never be restyled, sits at ~0.09, so 0.28 clears both.
    const minimumSubtitleTop = videoRect.top + videoRect.height * 0.28;
    const maximumSubtitleHeight = videoRect.height * 0.3;
    const elements = new Set();
    const candidateRoots = document.querySelectorAll(SUBTITLE_TEXT_SELECTOR);

    for (const candidateRoot of candidateRoots) {
      if (!(candidateRoot instanceof HTMLElement) || root.contains(candidateRoot)) continue;
      const candidates = [candidateRoot, ...candidateRoot.querySelectorAll("span, div, p")];
      for (const candidate of candidates) {
        if (!(candidate instanceof HTMLElement)) continue;
        const text = candidate.textContent?.trim();
        if (!text) continue;

        const hasTextChild = [...candidate.children].some(child => child.textContent?.trim());
        if (hasTextChild) continue;

        const rect = candidate.getBoundingClientRect();
        const isInsideSubtitleRegion =
          rect.width > 0 &&
          rect.height > 0 &&
          rect.height <= maximumSubtitleHeight &&
          rect.top >= minimumSubtitleTop &&
          rect.bottom <= videoRect.bottom + 4 &&
          rect.right >= videoRect.left &&
          rect.left <= videoRect.right;
        if (isInsideSubtitleRegion) {
          elements.add(candidate);
        }
      }
    }

    return elements;
  }

  function lowestCommonAncestor(elements) {
    let ancestor = elements[0];
    for (let i = 1; i < elements.length && ancestor; i += 1) {
      while (ancestor && !ancestor.contains(elements[i])) {
        ancestor = ancestor.parentElement;
      }
    }
    return ancestor;
  }

  /**
   * Whether an element is safe to hand the subtitle stylesheet.
   *
   * The band check is what keeps the walk from reaching a full-bleed player
   * overlay: such an element starts at the top of the video, so it fails the
   * 0.28 floor before the episode title inside it is ever a concern. The chrome
   * check covers the layout where captions share a bottom bar with controls.
   */
  function isSubtitleContainer(el, videoRect) {
    if (!(el instanceof HTMLElement)) return false;
    if (el === document.body || el === document.documentElement) return false;
    // ensureRootAttached() moves our own panel into the fullscreen subtree,
    // which can make it a sibling — or a descendant — of the captions wrapper.
    // Stamping an ancestor of the panel would restyle the panel's own text.
    if (root.contains(el) || el.contains(root)) return false;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (rect.height > videoRect.height * 0.45) return false;
    if (rect.top < videoRect.top + videoRect.height * 0.28) return false;
    if (rect.bottom > videoRect.bottom + 4) return false;

    return el.querySelector(SUBTITLE_CHROME_SELECTOR) === null
      && el.querySelector(AD_INDICATOR_SELECTOR) === null
      && el.querySelector(AUTO_SKIP_SELECTOR) === null;
  }

  function stampSubtitleRoot(el) {
    if (subtitleRoot === el) return;
    if (subtitleRoot) subtitleRoot.removeAttribute(SUB_ROOT_ATTR);
    subtitleRoot = el;
    // An older installed version wrote `background-color: transparent` onto this
    // node directly. Inline declarations without !important lose to the
    // stylesheet, but clearing it keeps the DOM honest across an upgrade.
    el.style.removeProperty("background-color");
    el.setAttribute(SUB_ROOT_ATTR, "");
  }

  function subtitleRootChanged() {
    if (subtitleRoot) subtitleRoot.removeAttribute(SUB_ROOT_ATTR);
    subtitleRoot = null;
    subtitleCandidate = null;
    candidateText = "";
    candidateTurnovers = 0;
    discoveryMisses = 0;
  }

  /**
   * Promotes a container only once it has survived a cue turnover.
   *
   * There is no way to tell a persistent captions wrapper from a per-cue block
   * by inspection — both match the loose selectors, and the mobile build's
   * class names are hashed. So it is settled empirically: hold the candidate,
   * and stamp it once its text has changed underneath it while it stayed
   * connected. If it dies between cues instead, the walk starts one level up.
   */
  function trackCandidate(candidate) {
    if (candidate !== subtitleCandidate) {
      subtitleCandidate = candidate;
      candidateText = candidate.textContent || "";
      candidateTurnovers = 0;
      return;
    }

    const text = candidate.textContent || "";
    if (text && text !== candidateText) {
      candidateText = text;
      candidateTurnovers += 1;
    }

    if (candidateTurnovers >= 1) {
      stampSubtitleRoot(candidate);
    }
  }

  function discoverSubtitleRoot() {
    if (!subtitleEnabled) return;
    if (subtitleRoot && subtitleRoot.isConnected) return;
    if (subtitleRoot) subtitleRootChanged();

    const video = findVideo();
    if (!video) return;
    const videoRect = video.getBoundingClientRect();
    if (videoRect.width <= 0 || videoRect.height <= 0) return;

    const leaves = [...findSubtitleTextElements(video)];
    if (!leaves.length) {
      // No cue on screen, which is the normal state most of the time. Back off
      // so an idle player is not paying for a DOM sweep on every insertion.
      discoveryMisses += 1;
      return;
    }
    discoveryMisses = 0;

    let node = lowestCommonAncestor(leaves);
    if (!node) return;

    // Take the *highest* ancestor that still looks like a captions region: the
    // higher it is, the likelier it outlives an individual cue.
    let best = null;
    for (let depth = 0; node && depth < 8; depth += 1) {
      if (isSubtitleContainer(node, videoRect)) best = node;
      else if (best) break;
      node = node.parentElement;
    }

    if (best) trackCandidate(best);
  }

  function scheduleDiscovery() {
    if (discoveryTimer || !subtitleEnabled) return;
    if (subtitleRoot && subtitleRoot.isConnected) return;
    const delay = discoveryMisses > 4 ? 2000 : 250;
    discoveryTimer = window.setTimeout(() => {
      discoveryTimer = 0;
      discoverSubtitleRoot();
    }, delay);
  }

  /**
   * Marks a freshly-inserted node as a cue, from inside the observer callback.
   *
   * MutationObserver callbacks run at the microtask checkpoint, before the next
   * paint, so the stylesheet rule is resolved in time even for players that
   * rebuild the container on every cue and therefore never satisfy the
   * turnover test above. One attribute write, and `data-` attributes are not in
   * the observer's attributeFilter, so it cannot feed back into itself.
   */
  function stampCueNode(node) {
    if (subtitleRoot && subtitleRoot.contains(node)) return;
    if (root.contains(node) || node.contains(root)) return;

    let target = null;
    if (node.matches(SUBTITLE_TEXT_SELECTOR)) target = node;
    else target = node.querySelector(SUBTITLE_TEXT_SELECTOR);
    if (!target || target.hasAttribute(SUB_CUE_ATTR)) return;
    if (target.querySelector(SUBTITLE_CHROME_SELECTOR)) return;

    // The same band the discovery walk uses, and it is not optional here:
    // SUBTITLE_TEXT_SELECTOR is deliberately loose, so without a geometry gate
    // this path would stamp the episode title — the one element the gate exists
    // to protect — the moment Prime inserted it. One forced layout per inserted
    // cue is a fair price, and it replaces a sweep that ran twenty times a second.
    const video = attachedVideo;
    if (!video) return;
    const videoRect = video.getBoundingClientRect();
    if (videoRect.height <= 0) return;

    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    if (rect.height > videoRect.height * 0.45) return;
    if (rect.top < videoRect.top + videoRect.height * 0.28) return;
    if (rect.bottom > videoRect.bottom + 4) return;

    target.setAttribute(SUB_CUE_ATTR, "");
  }

  function clearCueStamps() {
    for (const el of document.querySelectorAll(`[${SUB_CUE_ATTR}]`)) {
      el.removeAttribute(SUB_CUE_ATTR);
    }
  }

  function observeVideoSize(video) {
    videoSizeObserver?.disconnect();
    if (typeof ResizeObserver !== "function") return;
    // The subtitle size is derived from the video's rendered height, and that
    // changes on rotation, on fullscreen, and whenever the letterboxing changes
    // for a different aspect ratio — the last of which fires no window event.
    videoSizeObserver = new ResizeObserver(() => applySubtitleStyles(video));
    videoSizeObserver.observe(video);
  }

  // ── Observer ───────────────────────────────────────────────────────────────

  let currentObservedContainer = null;
  let subtitleObserver = null;
  let adCheckTimer = 0;
  let adWatchTimers = [];

  function scheduleAdCheck(delay = 60) {
    if (adCheckTimer) return;
    adCheckTimer = window.setTimeout(() => {
      adCheckTimer = 0;
      checkAndHandleAds();
    }, delay);
  }

  /**
   * Re-checks shortly after an ad indicator appears.
   *
   * isAdIndicatorActive requires countdown-shaped text, and Prime mounts the
   * element before filling it in. The insertion is the only mutation record we
   * get — the text arriving is characterData, which is not observed — so the
   * check has to be repeated a couple of times or the shield waits for the
   * safety tick.
   */
  function armAdWatch() {
    for (const timer of adWatchTimers) window.clearTimeout(timer);
    adWatchTimers = [60, 120, 350, 800].map((delay) =>
      window.setTimeout(() => checkAndHandleAds(), delay)
    );
  }

  function updateSubtitleObserver() {
    // This observer drives both ad detection and subtitle discovery, so it must
    // stay connected regardless of subtitleEnabled — otherwise disabling
    // subtitles would silently degrade ad-detection latency from "near-instant
    // on mutation" to a full safety tick, an unintended coupling between two
    // unrelated features.
    const video = findVideo();
    const targetContainer = video
      ? (video.closest(".webPlayerSDKContainer, .atvwebplayersdk-player-container, [id*='player' i], #player, .player") || video.parentElement || document.body)
      : document.body;

    if (currentObservedContainer === targetContainer && subtitleObserver) {
      return;
    }

    if (subtitleObserver) {
      subtitleObserver.disconnect();
    } else {
      subtitleObserver = new MutationObserver((mutations) => {
        // Every record is examined. The previous version dropped the whole
        // batch whenever a debounce timer was armed, and broke out of the scan
        // on the first record of either kind — so the record that actually
        // announced a new cue was routinely thrown away.
        let sawInsertion = false;
        let sawAdCandidate = false;
        let sawAttribute = false;

        // The countdown leaving is the end of the ad. Waiting for the next tick
        // instead would play a second and a half of the episode at ad speed.
        if (isAdCurrentlyActive && !firstNoAdAt && knownAdIndicators.some((indicator) => !indicator.isConnected)) {
          checkAndHandleAds();
        }

        for (const mutation of mutations) {
          if (mutation.type === "attributes") {
            // A progress bar restyled every frame kept the 60ms debounce
            // saturated (~15 full DOM checks a second). Only a change on or
            // above ad UI can reveal an ad; everything else waits for the tick.
            const target = mutation.target;
            if (!sawAttribute && target instanceof Element && !root.contains(target)
                && (target.matches(AD_INDICATOR_SELECTOR)
                    || knownAdIndicators.some((indicator) => target.contains(indicator)))) {
              sawAttribute = true;
            }
            continue;
          }
          if (mutation.type !== "childList") continue;

          for (const node of mutation.addedNodes) {
            if (!(node instanceof HTMLElement) || root.contains(node)) continue;
            sawInsertion = true;
            if (subtitleEnabled) stampCueNode(node);
            if (!sawAdCandidate && (node.matches(AD_INDICATOR_SELECTOR) || node.querySelector(AD_INDICATOR_SELECTOR))) {
              sawAdCandidate = true;
            }
          }
        }

        if (sawInsertion) scheduleDiscovery();
        if (sawAdCandidate) armAdWatch();
        else if (sawInsertion || sawAttribute) scheduleAdCheck();
      });
    }

    currentObservedContainer = targetContainer;
    subtitleObserver.observe(targetContainer, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"]
    });
  }

  // ── Setting mutators ───────────────────────────────────────────────────────

  function setSpeed(nextSpeed) {
    speed = Number(clamp(nextSpeed).toFixed(2));
    // The rate write is the only thing the user asked for, and it is cheap.
    // Everything else — storage, label, active states, the rail indicator —
    // is deferred so it cannot land in the same task as the write.
    applySpeed();
    persist(STORAGE_KEY, String(speed));
    rememberTitleSpeed();
    scheduleUiSync();
  }

  function rememberTitleSpeed() {
    const key = currentTitleKey();
    if (!key) return;
    // Delete first so the title moves to the newest end of the Map.
    titleSpeeds.delete(key);
    titleSpeeds.set(key, speed);
    while (titleSpeeds.size > MAX_TITLE_SPEEDS) {
      titleSpeeds.delete(titleSpeeds.keys().next().value);
    }
    persist(TITLE_SPEEDS_KEY, JSON.stringify([...titleSpeeds]));
  }

  /**
   * Notices that the page moved to another title (Prime Video is a single-page
   * app, so nothing reloads) and switches to the speed remembered for it.
   */
  function followTitle() {
    const key = currentTitleKey();
    if (key === lastTitleKey) return;
    lastTitleKey = key;

    const remembered = key ? titleSpeeds.get(key) : undefined;
    if (remembered === undefined || remembered === speed) return;
    speed = remembered;
    persist(STORAGE_KEY, String(speed));
    applySpeed();
    scheduleUiSync();
  }

  function setSubtitleColor(nextColor) {
    subtitleColor = nextColor;
    persist(SUBTITLE_STORAGE_KEY, subtitleColor);
    if (!subtitleEnabled) {
      setSubtitleEnabled(true);
      return;
    }
    applySubtitleStyles();
    scheduleUiSync();
  }

  function setSubtitleEnabled(enabled) {
    subtitleEnabled = Boolean(enabled);
    persist(SUBTITLE_ENABLED_KEY, String(subtitleEnabled));
    if (!subtitleEnabled) {
      subtitleRootChanged();
      clearCueStamps();
    }
    ensureSubtitleStyle();
    applySubtitleStyles();
    updateSubtitleObserver();
    scheduleDiscovery();
    scheduleUiSync();
  }

  function setSubtitleSize(val) {
    const pct = parseInt(val, 10);
    if (Number.isFinite(pct)) {
      subtitleSize = `${Math.min(MAX_SUBTITLE_SIZE, Math.max(MIN_SUBTITLE_SIZE, pct))}%`;
      persist(SUBTITLE_SIZE_KEY, subtitleSize);
      applySubtitleStyles();
    }
    // Also after a rejected or clamped entry: the field has to show what applies.
    scheduleUiSync();
  }

  function setSubtitleLift(val) {
    scheduleUiSync();
    if (!Number.isFinite(parseFloat(val))) return;
    const pct = clampLift(val);
    if (pct === subtitleLift) return;
    subtitleLift = pct;
    persist(SUBTITLE_LIFT_KEY, String(pct));
    // The rule that positions captions only exists in the sheet while the lift is
    // non-zero, so the sheet itself has to be rebuilt, not just the tokens.
    ensureSubtitleStyle();
    applySubtitleStyles();
  }

  function setAutoSkip(enabled) {
    autoSkipEnabled = Boolean(enabled);
    persist(AUTO_SKIP_KEY, String(autoSkipEnabled));
    if (autoSkipEnabled) scheduleAdCheck();
    scheduleUiSync();
  }

  function setSubtitleBg(mode) {
    subtitleBg = mode;
    persist(SUBTITLE_BG_KEY, subtitleBg);
    applySubtitleStyles();
    scheduleUiSync();
  }

  function setTheme(id) {
    themeId = id;
    persist(THEME_KEY, themeId);
    scheduleUiSync();
  }

  function setPreservePitch(enabled) {
    preservePitch = Boolean(enabled);
    persist(PRESERVE_PITCH_KEY, String(preservePitch));
    applySpeed();
    scheduleUiSync();
  }

  // ── 7. Panel styles ────────────────────────────────────────────────────────

  /** One theme's colours as custom properties, for the stylesheet below. */
  function themeRules(theme) {
    return Object.entries(theme.colors).map(([name, value]) => `--pvsc-${name}: ${value};`).join(" ");
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) {
      return;
    }

    const style = document.createElement("style");
    style.id = STYLE_ID;
    // Design note: this panel sits on top of a moving picture, usually in a dark
    // room. Surfaces are flat and opaque, large areas stay muted, and the accent
    // is spent on one solid block, the speed marker; everything else that is
    // "on" is smaller. There is deliberately no backdrop blur: it is a per-frame
    // GPU cost over playing video.
    //
    // Colours come only from THEMES and breakpoints change tokens rather than
    // rules, so a theme or a layout never needs an override of its own.
    style.textContent = `
      #${ROOT_ID} {
        ${themeRules(THEMES[0])}
        --pvsc-ease: cubic-bezier(0.22, 1, 0.36, 1);
        --pvsc-radius: 8px;
        --pvsc-gap: 8px;
        --pvsc-ctl: 30px;
        --pvsc-pad: 16px;
        --pvsc-panel-w: 304px;
        --pvsc-small: 12px;
        --pvsc-body: 13px;
        --pvsc-figure: 26px;
        --pvsc-launcher-w: 78px;
        --pvsc-launcher-h: 34px;
        --pvsc-launcher-shift: 0px;
        --pvsc-launcher-shift-y: 0px;
        --pvsc-dot: 24px;
        --pvsc-switch-w: 38px;
        --pvsc-switch-h: 22px;
        --pvsc-col-template: minmax(0, 1fr);
        --pvsc-divider: 1px;
        --pvsc-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;

        position: fixed;
        top: 76px;
        right: 18px;
        z-index: 2147483647;
        display: inline-flex;
        color: var(--pvsc-text);
        font-family: var(--pvsc-font);
        font-size: var(--pvsc-body);
        font-weight: 400;
        line-height: 1.3;
        letter-spacing: normal;
        text-transform: none;
        pointer-events: auto;
        transition: opacity 240ms ease;
      }
      ${THEMES.slice(1).map((theme) => `#${ROOT_ID}[data-pvsc-theme="${theme.id}"] { ${themeRules(theme)} }`).join("\n      ")}
      #${ROOT_ID}, #${ROOT_ID} *, #${ROOT_ID} *::before, #${ROOT_ID} *::after {
        box-sizing: border-box;
      }
      #${ROOT_ID}.pvsc-hidden {
        opacity: 0;
        pointer-events: none;
      }
      #${ROOT_ID}.pvsc-no-video {
        display: none;
      }

      /* ── Launcher ─────────────────────────────────────────────────────── */
      .pvsc-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
      }
      .pvsc-launcher {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        /* Fixed width, not min-width. The label swings between "1x" and
           "1.25x", and a growing button used to force a re-clamp — a synchronous
           layout, inside the click handler, on the same task as the rate write.
           Tabular figures plus a fixed box means the width never changes. */
        width: var(--pvsc-launcher-w);
        height: var(--pvsc-launcher-h);
        margin: 0;
        padding: 0;
        color: var(--pvsc-text);
        font-family: var(--pvsc-font);
        font-size: var(--pvsc-body);
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        background: var(--pvsc-surface);
        border: 1px solid var(--pvsc-line);
        border-radius: 999px;
        cursor: grab;
        user-select: none;
        /* Required for pointer-event dragging on touch: without it the browser
           claims the gesture for panning and fires pointercancel. */
        touch-action: none;
        transform: translate(var(--pvsc-launcher-shift), var(--pvsc-launcher-shift-y));
        transition: transform 240ms var(--pvsc-ease),
                    background-color 160ms ease, border-color 160ms ease, color 160ms ease;
      }
      .pvsc-launcher:active { cursor: grabbing; }
      .pvsc-launcher:focus-visible {
        outline: 2px solid var(--pvsc-accent);
        outline-offset: 2px;
      }
      #${ROOT_ID}.pvsc-menu-open .pvsc-launcher {
        border-color: var(--pvsc-accent);
      }
      .pvsc-launcher span {
        display: block;
      }
      .pvsc-launcher .pvsc-launcher-dot {
        width: 9px;
        height: 9px;
        background: var(--pvsc-dot-fill);
        border: 1px solid var(--pvsc-dot-edge);
        border-radius: 50%;
        transition: background-color 160ms ease, border-color 160ms ease;
      }

      /* ── Panel shell ──────────────────────────────────────────────────── */
      /* Always laid out and hidden with visibility, not display: a transition
         can then run in both directions, and the panel can be measured and
         placed before it is shown. placePanel() supplies the coordinates. */
      .pvsc-panel {
        position: absolute;
        left: var(--pvsc-panel-x, auto);
        top: var(--pvsc-panel-y, calc(100% + 8px));
        display: flex;
        flex-direction: column;
        gap: var(--pvsc-gap);
        width: var(--pvsc-panel-w);
        max-height: var(--pvsc-panel-max-h, calc(100vh - 16px));
        padding: var(--pvsc-pad);
        color-scheme: var(--pvsc-scheme);
        background: var(--pvsc-surface);
        border: 1px solid var(--pvsc-line);
        border-radius: 14px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        scrollbar-color: var(--pvsc-track) transparent;
        visibility: hidden;
        opacity: 0;
        transform: scale(0.97);
        transform-origin: var(--pvsc-panel-origin, top right);
        /* Closing is quicker than opening. Opacity and transform only, so both
           stay on the compositor over playing video. */
        transition: opacity 120ms ease-out, transform 120ms ease-out,
                    visibility 0s linear 120ms,
                    background-color 160ms ease, border-color 160ms ease;
      }
      #${ROOT_ID}.pvsc-menu-open .pvsc-panel {
        visibility: visible;
        opacity: 1;
        transform: none;
        transition: opacity 160ms ease-out, transform 220ms var(--pvsc-ease),
                    visibility 0s,
                    background-color 160ms ease, border-color 160ms ease;
      }
      .pvsc-rule {
        width: 100%;
        height: 1px;
        margin: 4px 0;
        border: 0;
        background: var(--pvsc-line);
        flex-shrink: 0;
      }
      .pvsc-cols {
        display: grid;
        grid-template-columns: var(--pvsc-col-template);
        column-gap: 24px;
        row-gap: var(--pvsc-gap);
        align-items: start;
      }
      .pvsc-col {
        display: flex;
        flex-direction: column;
        gap: var(--pvsc-gap);
        min-width: 0;
      }
      /* Stacked columns get the rule that separates them; side by side the gap
         between them does that job, so those layouts set the token to 0. */
      .pvsc-col + .pvsc-col {
        border-top: var(--pvsc-divider) solid var(--pvsc-line);
        margin-top: calc(var(--pvsc-divider) * 4);
        padding-top: calc(var(--pvsc-divider) * 11);
      }
      /* Every row is the same grid: label on the left edge, control on the
         right, so the eye runs down two straight lines. */
      .pvsc-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-height: var(--pvsc-ctl);
      }
      .pvsc-label {
        min-width: 0;
        color: var(--pvsc-dim);
      }
      .pvsc-label.pvsc-heading {
        color: var(--pvsc-text);
        font-weight: 600;
      }
      .pvsc-row-switch { cursor: pointer; }

      /* ── Shared control chrome ────────────────────────────────────────── */
      .pvsc-panel button,
      .pvsc-panel input {
        min-width: 0;
        height: var(--pvsc-ctl);
        margin: 0;
        padding: 0 10px;
        color: var(--pvsc-text);
        font-family: var(--pvsc-font);
        font-size: var(--pvsc-body);
        font-weight: 500;
        font-variant-numeric: tabular-nums;
        letter-spacing: normal;
        text-transform: none;
        background: var(--pvsc-raised);
        border: 0;
        border-radius: var(--pvsc-radius);
        box-shadow: none;
        cursor: pointer;
        user-select: none;
        touch-action: manipulation;
        -webkit-tap-highlight-color: transparent;
        transition: background-color 160ms ease, color 160ms ease, box-shadow 160ms ease;
      }
      .pvsc-panel button:active {
        background: var(--pvsc-press);
      }
      .pvsc-panel button:focus-visible,
      .pvsc-panel input:focus-visible {
        outline: 2px solid var(--pvsc-accent);
        outline-offset: 2px;
      }

      /* ── Speed ────────────────────────────────────────────────────────── */
      .pvsc-speed {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .pvsc-readout {
        display: block;
        color: var(--pvsc-text);
        font-size: var(--pvsc-figure);
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
        line-height: 1;
      }
      .pvsc-stepper {
        display: flex;
        gap: 6px;
        flex-shrink: 0;
      }
      .pvsc-panel .pvsc-step {
        width: calc(var(--pvsc-ctl) + 8px);
        padding: 0;
        font-size: 17px;
        line-height: 1;
      }
      .pvsc-rail {
        position: relative;
        display: grid;
        grid-template-columns: repeat(6, 1fr);
        padding: 3px;
        background: var(--pvsc-raised);
        border-radius: 10px;
      }
      .pvsc-rail-marker {
        position: absolute;
        top: 3px;
        left: 0;
        height: calc(100% - 6px);
        background: var(--pvsc-accent);
        border-radius: 7px;
        opacity: 0;
        pointer-events: none;
        transition: transform 260ms var(--pvsc-ease),
                    opacity 160ms ease, background-color 160ms ease;
      }
      /* Set for the frame the marker reappears in, so it lands on the current
         stop instead of sliding in from wherever it was last left. */
      .pvsc-rail-marker.pvsc-snap {
        transition: none;
      }
      .pvsc-panel .pvsc-rail button {
        position: relative;
        z-index: 1;
        padding: 0;
        background: transparent;
        border-radius: 7px;
      }
      .pvsc-panel .pvsc-rail button.pvsc-on {
        color: var(--pvsc-on-accent);
        font-weight: 600;
      }

      /* ── Switches ─────────────────────────────────────────────────────── */
      /* The button keeps the full control height as its hit area; the track and
         knob are drawn inside it. */
      .pvsc-panel .pvsc-switch {
        position: relative;
        width: var(--pvsc-switch-w);
        padding: 0;
        background: transparent;
        flex-shrink: 0;
      }
      .pvsc-panel .pvsc-switch::before,
      .pvsc-panel .pvsc-switch::after {
        content: "";
        position: absolute;
        top: 50%;
        left: 0;
        border-radius: 999px;
      }
      .pvsc-panel .pvsc-switch::before {
        width: 100%;
        height: var(--pvsc-switch-h);
        margin-top: calc(var(--pvsc-switch-h) / -2);
        background: transparent;
        border: 2px solid var(--pvsc-track);
        transition: background-color 180ms ease, border-color 180ms ease;
      }
      .pvsc-panel .pvsc-switch::after {
        width: calc(var(--pvsc-switch-h) - 10px);
        height: calc(var(--pvsc-switch-h) - 10px);
        margin: calc((var(--pvsc-switch-h) - 10px) / -2) 0 0 5px;
        background: var(--pvsc-track);
        transition: transform 220ms var(--pvsc-ease), background-color 180ms ease;
      }
      .pvsc-panel .pvsc-switch.pvsc-on::before {
        background: var(--pvsc-accent);
        border-color: var(--pvsc-accent);
      }
      .pvsc-panel .pvsc-switch.pvsc-on::after {
        background: var(--pvsc-on-accent);
        transform: translateX(calc(var(--pvsc-switch-w) - var(--pvsc-switch-h)));
      }

      /* ── Colour dots: subtitle colours and themes ─────────────────────── */
      /* Each button is 5px wider than its dot on either side; the negative
         margin puts the outer dots, not that padding, on the panel's edges. */
      .pvsc-dots {
        display: flex;
        justify-content: space-between;
        margin: 0 -5px;
      }
      .pvsc-panel .pvsc-swatch,
      .pvsc-panel .pvsc-theme {
        display: grid;
        place-items: center;
        width: calc(var(--pvsc-dot) + 10px);
        padding: 0;
        background: transparent;
        border-radius: 999px;
      }
      .pvsc-dot {
        display: block;
        width: var(--pvsc-dot);
        height: var(--pvsc-dot);
        background-origin: border-box;
        border: 1px solid var(--pvsc-line);
        border-radius: 50%;
        transition: box-shadow 160ms ease;
      }
      .pvsc-panel .pvsc-theme { width: calc(var(--pvsc-dot) + 6px); }
      .pvsc-theme .pvsc-dot {
        width: calc(var(--pvsc-dot) - 4px);
        height: calc(var(--pvsc-dot) - 4px);
      }
      /* A gap of panel colour, then a ring in the text colour: visible around
         every swatch, whichever theme is behind it. */
      .pvsc-on > .pvsc-dot {
        box-shadow: 0 0 0 2px var(--pvsc-surface), 0 0 0 4px var(--pvsc-text);
      }

      /* ── Number fields ────────────────────────────────────────────────── */
      .pvsc-field {
        display: flex;
        align-items: center;
        background: var(--pvsc-raised);
        border-radius: var(--pvsc-radius);
        flex-shrink: 0;
      }
      .pvsc-panel .pvsc-size-input {
        width: 34px;
        padding: 0;
        text-align: right;
        cursor: text;
        -moz-appearance: textfield;
      }
      .pvsc-size-input::-webkit-outer-spin-button,
      .pvsc-size-input::-webkit-inner-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      .pvsc-unit {
        width: 20px;
        padding-left: 2px;
        color: var(--pvsc-dim);
      }

      /* ── Choices and actions ──────────────────────────────────────────── */
      .pvsc-segments {
        display: flex;
        background: var(--pvsc-raised);
        border-radius: var(--pvsc-radius);
        flex-shrink: 0;
      }
      .pvsc-panel .pvsc-segments button {
        background: transparent;
        color: var(--pvsc-dim);
      }
      .pvsc-panel .pvsc-segments button.pvsc-on {
        color: var(--pvsc-text);
        background: var(--pvsc-press);
      }
      .pvsc-panel .pvsc-value-btn {
        min-width: 76px;
      }
      .pvsc-panel .pvsc-value-btn.pvsc-on {
        color: var(--pvsc-accent);
      }
      .pvsc-panel .pvsc-skip {
        width: 100%;
      }
      .pvsc-panel .pvsc-skip:disabled {
        color: var(--pvsc-dim);
        cursor: default;
      }
      .pvsc-stats {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        column-gap: 16px;
        color: var(--pvsc-dim);
        font-size: var(--pvsc-small);
        font-variant-numeric: tabular-nums;
      }

      /* Hover only where the pointer can hover. On touch a tapped button kept
         its hover fill until the next tap elsewhere, which read as stuck. */
      @media (hover: hover) {
        .pvsc-launcher:hover {
          background: var(--pvsc-raised);
        }
        .pvsc-panel button:not(:disabled):hover {
          background: var(--pvsc-hover);
        }
        .pvsc-panel .pvsc-segments button:hover {
          color: var(--pvsc-text);
        }
        .pvsc-panel .pvsc-segments button.pvsc-on:hover {
          background: var(--pvsc-press);
        }
        .pvsc-panel .pvsc-rail button.pvsc-on:hover,
        .pvsc-panel .pvsc-switch:hover {
          background: transparent;
        }
      }

      /* ══ Short desktop window: two columns instead of a scrollbar ══════ */
      @media (max-height: 640px) and (min-width: 769px) {
        #${ROOT_ID} {
          --pvsc-panel-w: 560px;
          --pvsc-divider: 0px;
          --pvsc-col-template: minmax(0, 1fr) minmax(0, 1fr);
        }
        .pvsc-stats { grid-column: 1 / -1; }
      }

      /* ══ Touch: bigger targets, panel becomes a sheet ══════════════════ */
      @media ${TOUCH_QUERY} {
        #${ROOT_ID} {
          --pvsc-ctl: 44px;
          --pvsc-gap: 4px;
          --pvsc-pad: 16px;
          --pvsc-small: 13px;
          --pvsc-body: 15px;
          --pvsc-figure: 30px;
          --pvsc-launcher-w: 88px;
          --pvsc-launcher-h: 44px;
          --pvsc-dot: 30px;
          --pvsc-switch-w: 46px;
          --pvsc-switch-h: 26px;
          --pvsc-col-template: minmax(0, 1fr);
          --pvsc-divider: 1px;
        }
        /* On touch there is no hover to bring the control back, and a tap that
           passes through to the player toggles Prime's own overlay instead. So
           the idle state stays dimly visible and tappable rather than gone. */
        #${ROOT_ID}.pvsc-hidden {
          opacity: 0.32;
          pointer-events: auto;
        }
        .pvsc-panel {
          position: fixed;
          inset: auto 0 0 0;
          width: 100%;
          max-width: 100%;
          /* Always leaves room above for the launcher, which closes the sheet. */
          max-height: min(88vh, calc(100vh - var(--pvsc-launcher-h) - 16px));
          border-radius: 18px 18px 0 0;
          border-width: 1px 0 0 0;
          padding-bottom: max(var(--pvsc-pad), env(safe-area-inset-bottom, 0px));
          padding-left: max(var(--pvsc-pad), env(safe-area-inset-left, 0px));
          padding-right: max(var(--pvsc-pad), env(safe-area-inset-right, 0px));
          box-shadow: 0 -8px 28px rgba(0, 0, 0, 0.5);
          opacity: 1;
          transform: translateY(100%);
          transition: transform 200ms ease-in, visibility 0s linear 200ms,
                      background-color 160ms ease, border-color 160ms ease;
        }
        #${ROOT_ID}.pvsc-menu-open .pvsc-panel {
          transition: transform 320ms var(--pvsc-ease), visibility 0s,
                      background-color 160ms ease, border-color 160ms ease;
        }
        .pvsc-panel .pvsc-size-input { width: 40px; }
        .pvsc-unit { width: 24px; }
      }

      /* ══ Touch landscape: side sheet, two columns, no scrolling ════════ */
      @media (pointer: coarse) and (orientation: landscape),
             (hover: none) and (orientation: landscape),
             (max-width: 768px) and (orientation: landscape) {
        /* Sized for a 724x332 WebView, where every row has to fit at once. */
        #${ROOT_ID} {
          --pvsc-ctl: 40px;
          --pvsc-gap: 2px;
          --pvsc-pad: 14px;
          --pvsc-small: 12px;
          --pvsc-body: 14px;
          --pvsc-figure: 24px;
          --pvsc-dot: 26px;
          --pvsc-panel-w: min(560px, 74vw);
          --pvsc-divider: 0px;
          --pvsc-col-template: minmax(0, 1.08fr) minmax(0, 1fr);
        }
        .pvsc-panel {
          left: auto;
          width: var(--pvsc-panel-w);
          max-width: var(--pvsc-panel-w);
          max-height: 100vh;
          padding-top: 10px;
          padding-bottom: max(8px, env(safe-area-inset-bottom, 0px));
          border-radius: 18px 0 0 0;
          border-width: 1px 0 0 1px;
          transform: translateX(100%);
        }
        /* The figure, the stepper and the rail share one line here. */
        .pvsc-speed {
          flex-direction: row;
          align-items: center;
          gap: 14px;
        }
        .pvsc-speed .pvsc-row { gap: 8px; flex-shrink: 0; }
        .pvsc-speed .pvsc-readout { min-width: 68px; }
        .pvsc-rail { flex: 1; min-width: 0; }
        .pvsc-panel .pvsc-rail button { height: calc(var(--pvsc-ctl) - 6px); }
        .pvsc-rule { margin: 2px 0; }
        .pvsc-cols { column-gap: 20px; }
        .pvsc-stats { grid-column: 1 / -1; margin-top: 2px; }
        .pvsc-panel .pvsc-segments button { padding: 0 8px; }
      }

      @media (prefers-reduced-motion: reduce) {
        #${ROOT_ID} *,
        #${ROOT_ID} *::before,
        #${ROOT_ID} *::after,
        #${ROOT_ID} {
          transition: none !important;
          animation: none !important;
        }
      }
    `;
    document.documentElement.appendChild(style);
  }

  // ── 8. Panel DOM ───────────────────────────────────────────────────────────

  function clickSkipButtons() {
    let clicked = 0;
    for (const button of document.querySelectorAll(AUTO_SKIP_SELECTOR)) {
      if (isVisible(button)) {
        try {
          button.click();
          clicked += 1;
        } catch {}
      }
    }
    return clicked;
  }

  /** Typing in the panel must not reach the page's own hotkeys or tap handlers. */
  function bindNumberInput(input, apply) {
    input.addEventListener("change", () => apply(input.value));
    // The sync leaves a focused field alone, so catch it up once it is left.
    input.addEventListener("blur", scheduleUiSync);
    input.addEventListener("keydown", (event) => {
      event.stopPropagation(); // prevent global hotkeys from firing while typing
      if (event.key === "Enter") { apply(input.value); input.blur(); }
      if (event.key === "Escape") { input.blur(); }
    });
    input.addEventListener("pointerdown", (event) => event.stopPropagation());
    input.addEventListener("click", (event) => { event.stopPropagation(); input.select(); });
  }

  function makeButton(text, className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
      // A mouse click leaves focus on the button, where the next press of Space
      // would repeat it instead of pausing the video. Keyboard clicks report 0.
      if (event.detail > 0) button.blur();
      showControls();
    });
    return button;
  }

  function isVisible(element) {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return rect.width > 12 && rect.height > 12 && style.visibility !== "hidden" && style.display !== "none";
  }

  let closeButtonCache = null;
  let closeButtonCacheKey = "";
  let closeButtonSweptAt = 0;

  function findCloseButton() {
    // Sweeping every interactive element in Prime's DOM and calling
    // getComputedStyle on each is one of the most expensive things this script
    // can do, so the result is cached per document/viewport and only computed
    // when the panel actually has nowhere else to go.
    const cacheKey = `${location.pathname}|${window.innerWidth}x${window.innerHeight}`;
    if (closeButtonCacheKey === cacheKey && closeButtonCache?.isConnected) {
      // Hidden, it measures as a zero box in the corner; the last spot still holds.
      return isVisible(closeButtonCache) ? closeButtonCache : null;
    }
    // A miss was re-swept every second (refresh runs on the idle tick); the
    // button only appears with Prime's overlay, so retrying every 10s is enough.
    if (closeButtonCacheKey === cacheKey && !closeButtonCache && Date.now() - closeButtonSweptAt < 10000) {
      return null;
    }
    closeButtonSweptAt = Date.now();

    const candidates = Array.from(document.querySelectorAll("button, [role='button'], [aria-label], [title]"));
    let fallback = null;

    for (const element of candidates) {
      if (element === root || root.contains(element) || !isVisible(element)) {
        continue;
      }

      const rect = element.getBoundingClientRect();
      if (rect.top < 32 || rect.top > 150 || rect.left < window.innerWidth * 0.55) {
        continue;
      }

      const label = [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent,
      ].filter(Boolean).join(" ").toLowerCase();

      if (/(close|exit|dismiss|kapat|çık|cikis|çikiş|x\b)/i.test(label)) {
        closeButtonCacheKey = cacheKey;
        closeButtonCache = element;
        return element;
      }

      if (!fallback || rect.right > fallback.getBoundingClientRect().right) {
        fallback = element;
      }
    }

    closeButtonCacheKey = cacheKey;
    closeButtonCache = fallback;
    return fallback;
  }

  let savedPositionCache;

  function readSavedPosition() {
    if (savedPositionCache !== undefined) return savedPositionCache;
    try {
      const position = JSON.parse(readStored(POSITION_KEY) || "null");
      savedPositionCache = position && Number.isFinite(position.left) && Number.isFinite(position.top)
        ? position
        : null;
    } catch {
      savedPositionCache = null;
    }
    return savedPositionCache;
  }

  function clampPosition(left, top) {
    const rect = root.getBoundingClientRect();
    // The fallbacks matter: while no video is on screen the panel is
    // display:none and measures 0x0, and that is exactly when the saved
    // position is first restored. Reading the launcher tokens keeps the
    // fallback correct on both layouts instead of hard-coding desktop sizes.
    const styles = window.getComputedStyle(root);
    const width = rect.width || parseFloat(styles.getPropertyValue("--pvsc-launcher-w")) || 76;
    const height = rect.height || parseFloat(styles.getPropertyValue("--pvsc-launcher-h")) || 34;

    return {
      left: Math.min(Math.max(8, left), Math.max(8, window.innerWidth - width - 8)),
      top: Math.min(Math.max(8, top), Math.max(8, window.innerHeight - height - 8)),
    };
  }

  function setPosition(left, top, save) {
    const position = clampPosition(left, top);
    root.style.left = `${position.left}px`;
    root.style.top = `${position.top}px`;
    root.style.right = "auto";

    if (save) {
      savedPositionCache = position;
      persist(POSITION_KEY, JSON.stringify(position));
    }
  }

  let lastKnownMenuPos = null;

  function placeNearCloseButton(closeButton) {
    if (readSavedPosition()) {
      return;
    }

    const closeRect = closeButton.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    const width = rootRect.width || 76;
    const height = rootRect.height || 34;
    let left = closeRect.right + 10;

    if (left + width > window.innerWidth - 8) {
      left = closeRect.left - width - 10;
    }

    lastKnownMenuPos = { left, top: closeRect.top + (closeRect.height - height) / 2 };
    setPosition(lastKnownMenuPos.left, lastKnownMenuPos.top, false);
  }

  function getFullscreenElement() {
    return document.fullscreenElement
      || document.webkitFullscreenElement
      || document.mozFullScreenElement
      || document.msFullscreenElement
      || null;
  }

  /**
   * Keeps the panel inside whichever element is currently fullscreen.
   *
   * A fullscreen element is promoted to the browser's top layer, which renders
   * above the whole normal layer tree — `z-index` cannot compete with it. On
   * Android WebView the fullscreen subtree is handed to the host as a separate
   * view entirely. Either way a panel left on `documentElement` is invisible
   * for the whole of fullscreen playback, which on a phone is the only way
   * anyone watches. So it has to be re-parented into the fullscreen element,
   * and moved back out when fullscreen ends.
   */
  function ensureRootAttached() {
    const host = getFullscreenElement() || document.documentElement;
    if (root.parentNode !== host) {
      host.appendChild(root);
    }
  }

  function refresh() {
    ensureRootAttached();
    ensureAdShieldStyle();

    const video = findVideo();
    if (!video) {
      root.classList.add("pvsc-no-video");
      setMenuOpen(false);
      return;
    }

    root.classList.remove("pvsc-no-video");
    attachVideoListeners(video);

    // Not while it is being dragged: the drop would then save this spot instead.
    if (!isDragging && !readSavedPosition()) {
      // The close-button heuristic assumes a desktop title bar and on a phone it
      // parks the panel on top of Prime's own control row (volume / close), where
      // the two fight for the same taps. Touch devices get a fixed safe corner
      // clear of that row instead; the panel is still draggable from there.
      const closeButton = isTouch ? null : findCloseButton();
      if (closeButton) {
        placeNearCloseButton(closeButton);
      } else if (isTouch) {
        // 110px down clears Prime's own top control row.
        const width = root.getBoundingClientRect().width || 84;
        setPosition(window.innerWidth - width - 12, 110, false);
      } else if (lastKnownMenuPos) {
        setPosition(lastKnownMenuPos.left, lastKnownMenuPos.top, false);
      } else {
        setPosition(window.innerWidth - 96, 78, false);
      }
    }

    updateSubtitleObserver();
    applySubtitleStyles(video);
    scheduleDiscovery();
  }

  // ── UI sync (rAF-coalesced) ────────────────────────────────────────────────

  let uiSyncHandle = 0;

  function scheduleUiSync() {
    if (uiSyncHandle) return;
    uiSyncHandle = window.requestAnimationFrame(() => {
      uiSyncHandle = 0;
      syncUi();
    });
  }

  /** Marks a button as the chosen one, or not, for the eye and for a screen reader. */
  function setPressed(button, on) {
    if (button.getAttribute("aria-pressed") === String(on)) return;
    button.classList.toggle("pvsc-on", on);
    button.setAttribute("aria-pressed", String(on));
  }

  /** The sync runs every second while the panel is open; most texts have not changed. */
  function setText(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }

  /**
   * Shows a new speed, letting the figure settle in from the side it came from:
   * from below when it went up, from above when it went down.
   */
  function showSpeed() {
    const text = format(speed);
    if (readout.textContent === text) return;
    readout.textContent = text;
    launcherValue.textContent = text;

    const rose = speed > shownSpeed;
    shownSpeed = speed;
    speedAnimation?.cancel();
    speedAnimation = null;
    const figure = isMenuOpen ? readout : launcherValue;
    if (matchQuery("(prefers-reduced-motion: reduce)") || typeof figure.animate !== "function") return;
    speedAnimation = figure.animate(
      [{ opacity: 0.35, transform: `translateY(${rose ? 5 : -5}px)` }, { opacity: 1, transform: "none" }],
      { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  }

  let shownSpeed = speed;
  let speedAnimation = null;

  function syncUi() {
    if (root.getAttribute("data-pvsc-theme") !== themeId) root.setAttribute("data-pvsc-theme", themeId);
    showSpeed();
    setToken("--pvsc-dot-fill", subtitleEnabled ? subtitleColor : "transparent");
    setToken("--pvsc-dot-edge", subtitleEnabled ? "var(--pvsc-line)" : "var(--pvsc-track)");

    for (const stop of stopButtons) {
      setPressed(stop, Math.abs(Number(stop.getAttribute("data-speed")) - speed) < 0.001);
    }
    updateRailMarker();

    setPressed(subtitleSwitch, subtitleEnabled);
    setPressed(pitchSwitch, preservePitch);
    setPressed(autoSkipSwitch, autoSkipEnabled);

    setText(sleepButton, sleepLabel());
    sleepButton.classList.toggle("pvsc-on", sleepDeadline > 0);

    for (const [input, value] of [[sizeInput, parseInt(subtitleSize, 10) || 150], [liftInput, subtitleLift]]) {
      if (input.value !== String(value) && document.activeElement !== input) input.value = String(value);
    }

    for (const button of bgButtons) {
      setPressed(button, button.getAttribute("data-backdrop") === subtitleBg);
    }
    for (const swatch of swatchButtons) {
      setPressed(swatch, subtitleEnabled && swatch.getAttribute("data-color").toLowerCase() === subtitleColor.toLowerCase());
    }
    for (const button of themeButtons) {
      setPressed(button, button.getAttribute("data-theme") === themeId);
    }

    if (isMenuOpen) {
      skipButton.disabled = ![...document.querySelectorAll(AUTO_SKIP_SELECTOR)].some(isVisible);
    }

    updateStatsDisplay();
    placePanel();
  }

  function updateRailMarker() {
    const index = PRESET_SPEEDS.findIndex((preset) => Math.abs(preset - speed) < 0.001);
    if (index < 0 || !isMenuOpen) {
      railMarker.style.opacity = "0";
      return;
    }
    const stop = stopButtons[index];
    // offsetLeft/offsetWidth are only meaningful once the panel is laid out,
    // which is why this runs from the rAF sync and on menu open rather than
    // straight out of the click handler.
    if (!stop.offsetWidth) {
      railMarker.style.opacity = "0";
      return;
    }
    const target = `translateX(${stop.offsetLeft}px)`;
    const width = `${stop.offsetWidth}px`;
    const reappearing = railMarker.style.opacity !== "1";
    if (!reappearing && railMarker.style.transform === target && railMarker.style.width === width) return;
    railMarker.classList.toggle("pvsc-snap", reappearing);
    // offsetLeft and `left: 0` are both resolved against the offsetParent's
    // padding edge — the rail is position:relative, so the two share an origin
    // and the offset can be used as the translation directly.
    railMarker.style.width = width;
    railMarker.style.transform = target;
    railMarker.style.opacity = "1";
    if (reappearing) {
      // Commit the snapped position before transitions come back on.
      void railMarker.offsetWidth;
      railMarker.classList.remove("pvsc-snap");
    }
  }

  const PANEL_MARGIN = 8;

  /** Writes a token only when it changes: this runs on every idle tick. */
  function setToken(name, value, element = root) {
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
  }

  /**
   * Puts the open panel where it fits on screen, next to the launcher.
   *
   * Works from boxes that no animation moves: the root (the launcher is shifted
   * inside it) and the panel's layout size. Measuring the animated boxes instead
   * made the launcher slide under the sheet and back out once a second.
   */
  function placePanel() {
    if (!isMenuOpen) return;
    const anchor = root.getBoundingClientRect();
    if (anchor.width === 0) return;

    if (window.getComputedStyle(panel).position === "fixed") {
      clearLauncherOfSheet(anchor);
      return;
    }
    setToken("--pvsc-launcher-shift", "0px");
    setToken("--pvsc-launcher-shift-y", "0px");

    const width = panel.offsetWidth;
    // scrollHeight is the whole content even while max-height cuts the box short;
    // the border is the only thing it leaves out.
    const wanted = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
    const roomBelow = window.innerHeight - PANEL_MARGIN * 2 - anchor.bottom;
    const roomAbove = anchor.top - PANEL_MARGIN * 2;
    const roomBeside = window.innerHeight - PANEL_MARGIN * 2;

    // Right edges line up by default; near the left edge the panel slides over
    // just far enough to stay whole.
    let left = Math.min(Math.max(PANEL_MARGIN, anchor.right - width), window.innerWidth - width - PANEL_MARGIN);
    let height = wanted;
    let top;

    const beside = [anchor.left - PANEL_MARGIN - width, anchor.right + PANEL_MARGIN]
      .find((x) => x >= PANEL_MARGIN && x + width <= window.innerWidth - PANEL_MARGIN);
    if (wanted <= roomBelow) {
      top = anchor.bottom + PANEL_MARGIN;
    } else if (wanted <= roomAbove) {
      top = anchor.top - PANEL_MARGIN - wanted;
    } else if (beside !== undefined) {
      left = beside;
      height = Math.min(wanted, roomBeside);
      top = Math.min(Math.max(PANEL_MARGIN, anchor.top), window.innerHeight - PANEL_MARGIN - height);
    } else {
      height = Math.max(roomBelow, roomAbove);
      top = roomBelow >= roomAbove ? anchor.bottom + PANEL_MARGIN : PANEL_MARGIN;
    }
    // Opening grows out of the launcher, wherever the panel ended up around it.
    const origin = `${Math.round(anchor.left + anchor.width / 2 - left)}px ${Math.round(anchor.top + anchor.height / 2 - top)}px`;

    setToken("--pvsc-panel-x", `${Math.round(left - anchor.left)}px`);
    setToken("--pvsc-panel-y", `${Math.round(top - anchor.top)}px`);
    setToken("--pvsc-panel-max-h", `${Math.ceil(height)}px`);
    setToken("--pvsc-panel-origin", origin);
  }

  /**
   * Moves the launcher clear of a sheet that covers it.
   *
   * In touch landscape the sheet is anchored bottom-right and the launcher's
   * default corner sits inside it, so opening the panel would bury its own
   * dismiss target. The sheet's resting box follows from its size alone, since
   * it is always flush with the bottom right corner.
   */
  function clearLauncherOfSheet(anchor) {
    const sheetLeft = window.innerWidth - panel.offsetWidth;
    const sheetTop = window.innerHeight - panel.offsetHeight;
    let shiftX = 0;
    let shiftY = 0;

    if (anchor.right > sheetLeft && anchor.bottom > sheetTop) {
      // Sideways first: that is the landscape case, where there is room beside
      // the sheet. A full-width sheet leaves only up.
      const wantedX = sheetLeft - PANEL_MARGIN - anchor.right;
      const wantedY = sheetTop - PANEL_MARGIN - anchor.bottom;
      if (anchor.left + wantedX >= PANEL_MARGIN) shiftX = wantedX;
      else if (anchor.top + wantedY >= PANEL_MARGIN) shiftY = wantedY;
    }
    setToken("--pvsc-launcher-shift", `${Math.round(shiftX)}px`);
    setToken("--pvsc-launcher-shift-y", `${Math.round(shiftY)}px`);
  }

  function showControls() {
    const video = findVideo();
    if (!video) {
      root.classList.add("pvsc-no-video");
      return;
    }

    attachVideoListeners(video);
    root.classList.remove("pvsc-no-video");
    root.classList.remove("pvsc-hidden");
    window.clearTimeout(hideTimer);

    if (!video.paused && !isMenuOpen && !isDragging) {
      hideTimer = window.setTimeout(() => {
        const currentVideo = findVideo();
        if (currentVideo && !currentVideo.paused && !isMenuOpen && !isDragging) {
          root.classList.add("pvsc-hidden");
        }
      }, 2000);
    }
  }

  function setMenuOpen(open) {
    if (open === isMenuOpen) return;
    isMenuOpen = open;
    launcher.setAttribute("aria-expanded", String(open));

    if (open) {
      window.clearTimeout(hideTimer);
      // Synced and placed first, so the panel opens where it belongs.
      syncUi();
      root.classList.remove("pvsc-hidden");
      root.classList.add("pvsc-menu-open");
    } else {
      root.classList.remove("pvsc-menu-open");
      setToken("--pvsc-launcher-shift", "0px");
      setToken("--pvsc-launcher-shift-y", "0px");
      showControls();
    }
  }

  ensureStyle();
  ensureSubtitleStyle();
  ensureAdShieldStyle();

  const existingRoot = document.getElementById(ROOT_ID);
  if (existingRoot) {
    existingRoot.remove();
  }

  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.className = "pvsc-no-video";
  root.setAttribute("aria-label", L.panelLabel);

  const wrap = document.createElement("div");
  wrap.className = "pvsc-wrap";

  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "pvsc-launcher";
  launcher.title = L.launcherTitle;
  launcher.setAttribute("aria-expanded", "false");
  launcher.setAttribute("aria-controls", PANEL_ID);
  const launcherValue = document.createElement("span");
  const launcherDot = document.createElement("span");
  launcherDot.className = "pvsc-launcher-dot";
  launcher.append(launcherValue, launcherDot);

  const panel = document.createElement("div");
  panel.className = "pvsc-panel";
  panel.id = PANEL_ID;
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", L.panelLabel);

  function makeElement(tag, className, text = "") {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  }

  /** A labelled line: the label on the left edge, its control on the right. */
  function makeRow(label, ...controls) {
    const row = makeElement("div", "pvsc-row");
    row.append(makeElement("span", "pvsc-label", label), ...controls);
    return row;
  }

  function makeRule() {
    return makeElement("hr", "pvsc-rule");
  }

  /** A row whose switch can be flipped by pressing anywhere along it. */
  function makeSwitchRow(label, actionLabel, hint, onToggle) {
    const button = makeButton("", "pvsc-switch", onToggle);
    button.setAttribute("aria-label", actionLabel);
    const row = makeRow(label, button);
    row.classList.add("pvsc-row-switch");
    if (hint) row.title = hint;
    row.addEventListener("click", (event) => {
      if (!button.contains(event.target)) button.click();
    });
    return [row, button];
  }

  /** A number that can be typed or stepped. Stepping spares a phone its keyboard. */
  function makeNumberField({ value, min, max, step, label, lessLabel, moreLabel, apply }) {
    const input = makeElement("input", "pvsc-size-input");
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value());
    input.setAttribute("aria-label", label);
    bindNumberInput(input, apply);

    const less = makeButton("−", "pvsc-step", () => apply(Math.max(min, value() - step)));
    less.setAttribute("aria-label", lessLabel);
    const more = makeButton("+", "pvsc-step", () => apply(Math.min(max, value() + step)));
    more.setAttribute("aria-label", moreLabel);

    const field = makeElement("div", "pvsc-field");
    field.append(less, input, makeElement("span", "pvsc-unit", "%"), more);
    return [field, input];
  }

  /** A round swatch; the ring that marks the chosen one is drawn around the dot. */
  function makeDot(className, name, color, onClick, secondColor = color) {
    const button = makeButton("", className, onClick);
    button.title = name;
    button.setAttribute("aria-label", name);
    const dot = makeElement("span", "pvsc-dot");
    dot.style.backgroundImage = `linear-gradient(135deg, ${color} 50%, ${secondColor} 50%)`;
    button.appendChild(dot);
    return button;
  }

  // ── Speed ─────────────────────────────────────────────────────────────────
  const speedBand = makeElement("div", "pvsc-speed");
  const readout = makeElement("span", "pvsc-readout", format(speed));
  readout.setAttribute("aria-live", "polite");
  launcherValue.textContent = format(speed);
  const stepDown = makeButton("−", "pvsc-step", () => setSpeed(speed - STEP));
  stepDown.setAttribute("aria-label", L.slower);
  const stepUp = makeButton("+", "pvsc-step", () => setSpeed(speed + STEP));
  stepUp.setAttribute("aria-label", L.faster);
  const stepper = makeElement("div", "pvsc-stepper");
  stepper.append(stepDown, stepUp);
  const speedRow = makeElement("div", "pvsc-row");
  speedRow.append(readout, stepper);

  const rail = makeElement("div", "pvsc-rail");
  rail.setAttribute("role", "group");
  rail.setAttribute("aria-label", L.speed);
  const railMarker = makeElement("div", "pvsc-rail-marker");
  rail.appendChild(railMarker);
  const stopButtons = PRESET_SPEEDS.map((preset) => {
    const stop = makeButton(formatStop(preset), "", () => setSpeed(preset));
    stop.setAttribute("data-speed", String(preset));
    stop.setAttribute("aria-label", L.timesSpeed(formatStop(preset)));
    rail.appendChild(stop);
    return stop;
  });
  speedBand.append(speedRow, rail);

  // ── Subtitles ─────────────────────────────────────────────────────────────
  const subsCol = makeElement("div", "pvsc-col");
  const [subsRow, subtitleSwitch] = makeSwitchRow(L.subtitles, L.toggleSubtitles, "", () => setSubtitleEnabled(!subtitleEnabled));
  subsRow.firstChild.classList.add("pvsc-heading");

  const swatches = makeElement("div", "pvsc-dots");
  const swatchButtons = PRESET_COLORS.map((preset) => {
    const swatch = makeDot("pvsc-swatch", L.colors[preset.id], preset.hex, () => setSubtitleColor(preset.hex));
    swatch.setAttribute("data-color", preset.hex);
    swatches.appendChild(swatch);
    return swatch;
  });

  const [sizeField, sizeInput] = makeNumberField({
    value: () => parseInt(subtitleSize, 10) || 150,
    min: MIN_SUBTITLE_SIZE, max: MAX_SUBTITLE_SIZE, step: 10,
    label: L.sizeLabel, lessLabel: L.smaller, moreLabel: L.larger, apply: setSubtitleSize
  });
  const [liftField, liftInput] = makeNumberField({
    value: () => subtitleLift,
    min: 0, max: MAX_SUBTITLE_LIFT, step: 5,
    label: L.raiseLabel, lessLabel: L.raiseLess, moreLabel: L.raiseMore, apply: setSubtitleLift
  });

  const backdrops = makeElement("div", "pvsc-segments");
  backdrops.setAttribute("role", "group");
  backdrops.setAttribute("aria-label", L.backdropLabel);
  const bgButtons = [["transparent", L.none], ["shadow", L.shadow], ["solid", L.solid]].map(([mode, name]) => {
    const button = makeButton(name, "", () => setSubtitleBg(mode));
    button.setAttribute("data-backdrop", mode);
    backdrops.appendChild(button);
    return button;
  });

  subsCol.append(subsRow, swatches, makeRow(L.size, sizeField), makeRow(L.raise, liftField), makeRow(L.backdrop, backdrops));

  // ── Playback and appearance ───────────────────────────────────────────────
  const actionsCol = makeElement("div", "pvsc-col");
  const [pitchRow, pitchSwitch] = makeSwitchRow(L.pitch, L.togglePitch, L.pitchHint, () => setPreservePitch(!preservePitch));
  const [autoSkipRow, autoSkipSwitch] = makeSwitchRow(L.autoSkip, L.toggleAutoSkip, L.autoSkipHint, () => setAutoSkip(!autoSkipEnabled));

  const sleepButton = makeButton(L.off, "pvsc-value-btn", () => cycleSleepTimer());
  sleepButton.title = L.sleepHint;
  sleepButton.setAttribute("aria-label", L.sleepLabel);

  const themeDots = makeElement("div", "pvsc-dots");
  themeDots.setAttribute("role", "group");
  themeDots.setAttribute("aria-label", L.theme);
  const themeButtons = THEMES.map(({ id, colors }) => {
    // Half surface, half accent: what the panel will look like, in one dot.
    const button = makeDot("pvsc-theme", L.themes[id], colors.surface, () => setTheme(id), colors.accent);
    button.setAttribute("data-theme", id);
    themeDots.appendChild(button);
    return button;
  });

  // Skip was keyboard-only ("n"), i.e. unreachable on a phone. Same action,
  // given a button.
  const skipButton = makeButton(L.skipIntro, "pvsc-skip", () => clickSkipButtons());
  skipButton.title = L.skipIntroHint;

  actionsCol.append(pitchRow, autoSkipRow, makeRow(L.sleep, sleepButton), makeRow(L.theme, themeDots), skipButton);

  const statsRow = makeElement("div", "pvsc-stats");
  const adsStat = makeElement("span", "");
  const speedStat = makeElement("span", "");
  statsRow.append(adsStat, speedStat);

  const cols = makeElement("div", "pvsc-cols");
  cols.append(subsCol, actionsCol, statsRow);
  panel.append(speedBand, makeRule(), cols);

  wrap.append(launcher, panel);
  root.appendChild(wrap);
  document.documentElement.appendChild(root);

  const savedPosition = readSavedPosition();
  if (savedPosition) {
    setPosition(savedPosition.left, savedPosition.top, false);
  }

  // Whatever changes the panel's box — rotating the device, a breakpoint
  // switch, content reflowing — is a reason to place it again. Watching the box itself catches all of them
  // without having to enumerate the triggers.
  let panelSizeObserver = null;
  if (typeof ResizeObserver === "function") {
    panelSizeObserver = new ResizeObserver(() => placePanel());
    panelSizeObserver.observe(panel);
  }

  syncUi();

  // ── 9. Scheduler & lifecycle ───────────────────────────────────────────────

  launcher.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const rect = root.getBoundingClientRect();
    isDragging = true;
    dragStarted = false;
    dragOffsetX = event.clientX - rect.left;
    dragOffsetY = event.clientY - rect.top;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    launcher.setPointerCapture(event.pointerId);
  });

  launcher.addEventListener("pointermove", (event) => {
    if (!isDragging) {
      return;
    }

    if (Math.abs(event.clientX - lastPointerX) > 3 || Math.abs(event.clientY - lastPointerY) > 3) {
      if (!dragStarted && isMenuOpen) {
        // An open sheet pushes the launcher aside and would hold it there, so
        // the sheet closes and the drag goes on from where the button is seen.
        const seen = launcher.getBoundingClientRect();
        const own = root.getBoundingClientRect();
        if (Math.abs(seen.left - own.left) > 3 || Math.abs(seen.top - own.top) > 3) {
          dragOffsetX = lastPointerX - seen.left;
          dragOffsetY = lastPointerY - seen.top;
          setMenuOpen(false);
        }
      }
      dragStarted = true;
    }

    if (dragStarted) {
      event.preventDefault();
      setPosition(event.clientX - dragOffsetX, event.clientY - dragOffsetY, false);
      placePanel();
    }
  });

  launcher.addEventListener("pointerup", (event) => {
    if (!isDragging) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    isDragging = false;
    try {
      launcher.releasePointerCapture(event.pointerId);
    } catch {}

    if (dragStarted) {
      const rect = root.getBoundingClientRect();
      setPosition(rect.left, rect.top, true);
      dragStarted = false;
      showControls();
      return;
    }

    setMenuOpen(!isMenuOpen);
  });

  // Without this, a gesture the browser steals (scroll, multi-touch) leaves
  // isDragging stuck true, which permanently disables the auto-hide timer.
  launcher.addEventListener("pointercancel", (event) => {
    if (!isDragging) {
      return;
    }

    isDragging = false;
    try {
      launcher.releasePointerCapture(event.pointerId);
    } catch {}

    if (dragStarted) {
      const rect = root.getBoundingClientRect();
      setPosition(rect.left, rect.top, true);
      dragStarted = false;
    }
    showControls();
  });

  // Pointers are handled above. A click that carries no pointer comes from the
  // keyboard or a screen reader.
  launcher.addEventListener("click", (event) => {
    if (event.detail === 0) setMenuOpen(!isMenuOpen);
  });

  root.addEventListener("click", (event) => event.stopPropagation());
  // Enter and Space work the focused control; Prime would also toggle playback.
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  });
  root.addEventListener("focusin", showControls);
  // The panel is re-parented into the fullscreen player (see ensureRootAttached),
  // so without this every menu tap also reaches Prime's tap-to-toggle handler.
  root.addEventListener("pointerdown", (event) => event.stopPropagation());
  document.addEventListener("pointerdown", (event) => {
    if (!root.contains(event.target)) {
      setMenuOpen(false);
    }
  }, { signal: lifecycleSignal });
  document.addEventListener("mousemove", showControls, { passive: true, signal: lifecycleSignal });
  document.addEventListener("touchstart", showControls, { passive: true, signal: lifecycleSignal });

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    const tagName = target instanceof HTMLElement ? target.tagName.toLowerCase() : "";
    const isTyping = target instanceof HTMLElement
      && (target.isContentEditable || tagName === "input" || tagName === "textarea" || tagName === "select");
    if (event.defaultPrevented || isTyping || event.ctrlKey || event.metaKey) {
      return;
    }
    // On a page without a player these are ordinary keys; the arrows scroll it.
    if (!findVideo()) return;

    if ((event.altKey || event.shiftKey) && (event.key === "c" || event.key === "C" || event.key === "ç" || event.key === "Ç")) {
      event.preventDefault();
      setSubtitleEnabled(!subtitleEnabled);
      showControls();
      return;
    }

    const key = (event.key || "").toLowerCase();
    if (key === "]" || key === "+" || key === "=" || event.key === "ArrowUp") {
      event.preventDefault();
      setSpeed(speed + STEP);
      showControls();
    } else if (key === "[" || key === "-" || key === "_" || event.key === "ArrowDown") {
      event.preventDefault();
      setSpeed(speed - STEP);
      showControls();
    } else if (key === "\\") {
      event.preventDefault();
      setSpeed(DEFAULT_SPEED);
      showControls();
    } else if (key === "s") {
      event.preventDefault();
      setSubtitleEnabled(!subtitleEnabled);
      showControls();
    } else if (key === "n") {
      event.preventDefault();
      clickSkipButtons();
    } else if (event.key === "Escape") {
      if (isMenuOpen && panel.contains(document.activeElement)) launcher.focus();
      setMenuOpen(false);
    }
  }, { capture: true, signal: lifecycleSignal });

  /**
   * Re-clamps the panel into the current viewport after it changes size.
   *
   * Never persists: rotation and the on-screen keyboard both fire resize, and
   * re-saving the squeezed coordinates would let a transient viewport
   * permanently overwrite the position the user actually chose.
   */
  function reflowPosition() {
    const saved = readSavedPosition();
    if (saved) {
      setPosition(saved.left, saved.top, false);
      return;
    }

    // While no video is on screen the panel is display:none and measures as a
    // zero rect at the origin. Repositioning from that would pin it to the
    // top-left corner for the rest of the session.
    const rect = root.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setPosition(rect.left, rect.top, false);
    }
  }

  function handleViewportChange() {
    isTouch = matchQuery(TOUCH_QUERY);
    closeButtonCacheKey = "";
    reflowPosition();
    refresh();
    scheduleUiSync();
  }

  window.addEventListener("resize", handleViewportChange, { signal: lifecycleSignal });

  // The layout used to be decided once, at install. A phone that was rotated,
  // or a desktop window that was resized across the breakpoint, kept whatever
  // the script guessed on the first frame while the CSS had already switched.
  const mediaWatchers = [TOUCH_QUERY, LANDSCAPE_QUERY].map((query) => {
    try {
      const list = window.matchMedia(query);
      list.addEventListener("change", handleViewportChange);
      return list;
    } catch {
      return null;
    }
  });

  for (const eventName of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(eventName, () => {
      ensureRootAttached();
      reflowPosition();
      applySubtitleStyles();
      showControls();
    }, { signal: lifecycleSignal });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      persistSpeedSavings();
      flushPersist();
      if (!isAdCurrentlyActive) stopTick();
    } else {
      setTickRate(isAdCurrentlyActive ? TICK_AD_MS : TICK_IDLE_MS);
    }
  }, { signal: lifecycleSignal });

  window.addEventListener("pagehide", () => {
    persistSpeedSavings();
    flushPersist();
  }, { signal: lifecycleSignal });

  // ── Tick ───────────────────────────────────────────────────────────────────

  let tickTimer = 0;
  let tickRate = 0;
  let refreshCounter = 0;

  function tick() {
    followTitle();
    const video = findVideo();
    if (video) {
      attachVideoListeners(video);
      if (!isRateWriteUnsafe(video)) {
        alignDefaultRate(video, targetRate());
        writeRate(video, targetRate());
      }
    }
    accountSpeedSavings(video);
    // Only the open panel shows the running figures, and only idle ticks are
    // slow enough to redraw it without noticing.
    if (isMenuOpen && tickRate >= TICK_IDLE_MS) scheduleUiSync();
    checkAndHandleAds(video);

    // The heavier housekeeping (re-parenting, positioning, observer retarget)
    // only needs to run occasionally, so it rides on the tick rather than owning
    // a timer of its own: every idle tick (1s), every 20th ad tick (2s).
    refreshCounter += 1;
    if (tickRate >= TICK_IDLE_MS || refreshCounter % 20 === 0) {
      refresh();
    }
  }

  function setTickRate(rate) {
    // visibilitychange restores the right rate when the tab is shown again.
    // Not during an ad: only the tick notices that it ended, and until then the
    // episode would run on at ad speed behind a minimised window.
    if (document.hidden && !isAdCurrentlyActive) {
      stopTick();
      return;
    }
    if (tickTimer && tickRate === rate) return;
    stopTick();
    tickRate = rate;
    tickTimer = window.setInterval(tick, rate);
  }

  function stopTick() {
    if (tickTimer) window.clearInterval(tickTimer);
    tickTimer = 0;
  }

  setTickRate(TICK_IDLE_MS);

  applySpeed();
  refresh();

  const controlApi = {
    installed: true,
    version: VERSION,
    applySpeed,
    refresh,
    applySubtitleStyles,
    checkAndHandleAds,
    clickSkipButtons,
    setSleepTimer,
    /** Read-only snapshot of the running counters, for hosts and tests. */
    stats() {
      return { adsBlockedCount, adsTimeSavedSecs, speedSavedSecs };
    },
    /**
     * Closes the menu if it is open. Returns whether it actually closed, so the
     * Android host can let the hardware Back button dismiss the menu first and
     * only fall through to history navigation when there was nothing to close.
     */
    closeMenu() {
      if (!isMenuOpen) {
        return false;
      }
      setMenuOpen(false);
      return true;
    },
    destroy() {
      stopTick();
      window.clearTimeout(hideTimer);
      window.clearTimeout(discoveryTimer);
      // A check still pending after teardown can re-engage ad mode, which
      // restarts the tick and re-attaches the removed panel.
      window.clearTimeout(adCheckTimer);
      for (const timer of adWatchTimers) window.clearTimeout(timer);
      if (uiSyncHandle) window.cancelAnimationFrame(uiSyncHandle);
      window.clearTimeout(sleepTimer);
      persistSpeedSavings();
      flushPersist();
      lifecycleController.abort();
      for (const list of mediaWatchers) {
        try { list?.removeEventListener("change", handleViewportChange); } catch {}
      }
      subtitleObserver?.disconnect();
      videoSizeObserver?.disconnect();
      panelSizeObserver?.disconnect();
      detachVideoListeners(attachedVideo);
      subtitleRootChanged();
      clearCueStamps();

      isAdCurrentlyActive = false;
      for (const video of shieldedVideos) {
        video.muted = wasMutedBeforeAd;
        alignDefaultRate(video, speed);
        writeRate(video, speed);
      }
      restoreHiddenVideos();
      removeAdCover();
      root.remove();
      document.getElementById(STYLE_ID)?.remove();
      document.getElementById(SUBTITLE_STYLE_ID)?.remove();
      document.getElementById(AD_SHIELD_STYLE_ID)?.remove();
      for (const token of ["--pvsc-sub-color", "--pvsc-sub-size", "--pvsc-sub-bg", "--pvsc-sub-shadow", "--pvsc-sub-pad", "--pvsc-sub-radius", "--pvsc-sub-lift"]) {
        document.documentElement.style.removeProperty(token);
      }
      if (window.__primeVideoSpeedControl === controlApi) {
        delete window.__primeVideoSpeedControl;
      }
    }
  };
  window.__primeVideoSpeedControl = controlApi;

  return "installed";
})();
