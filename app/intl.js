// Intl formatters are expensive to build and cheap to reuse. Every server
// formatter comes from here, keyed by locale and options.
const cache = new Map();

function cached(Constructor, locale, options = {}) {
  const key = `${Constructor.name}\u0000${locale}\u0000${JSON.stringify(options)}`;
  let formatter = cache.get(key);
  if (!formatter) {
    formatter = new Constructor(locale, options);
    cache.set(key, formatter);
  }
  return formatter;
}

export const numberFormat = (locale, options) =>
  cached(Intl.NumberFormat, locale, options);

export const dateTimeFormat = (locale, options) =>
  cached(Intl.DateTimeFormat, locale, options);
