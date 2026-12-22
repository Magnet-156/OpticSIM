// Studio remains usable when storage is disabled, damaged or full.
export const preferences = {
  get(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem('owb-studio:' + key));
      if (value === null || typeof value !== typeof fallback || Array.isArray(value)) return fallback;
      return value;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('owb-studio:' + key, JSON.stringify(value));
    } catch {
      // Settings are optional and only stored on this device.
    }
  },
};
