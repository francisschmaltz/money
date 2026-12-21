import { AsyncLocalStorage } from "node:async_hooks";

// One page render asks for the same accounts, recurring streams, holdings,
// and freshness from several sections and from both services. A read scope
// lets identical repository reads inside one request share one query.
const scope = new AsyncLocalStorage();

/** Runs operation with a fresh read cache unless one is already active. */
export function withReadScope(operation) {
  return scope.getStore() ? operation() : scope.run(new Map(), operation);
}

/** Express middleware: every GET or HEAD request gets its own read scope. */
export function readScopeMiddleware(request, _response, next) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    next();
    return;
  }
  scope.run(new Map(), next);
}

/**
 * Wraps the named read methods of target so identical calls in one scope run
 * once. Each caller gets its own copy, so in-place sorting or decoration by
 * one section cannot leak into another. Outside a scope calls pass through.
 */
export function memoizeReads(target, methods) {
  const memoized = new Set(methods);
  const wrappers = new Map();
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      if (!wrappers.has(property)) {
        wrappers.set(
          property,
          memoized.has(property)
            ? (...args) => cachedCall(object, value, property, args)
            : value.bind(object),
        );
      }
      return wrappers.get(property);
    },
  });
}

function cachedCall(object, method, property, args) {
  const cache = scope.getStore();
  if (!cache) return method.apply(object, args);
  const key = `${String(property)}\u0000${JSON.stringify(args)}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = Promise.resolve().then(() => method.apply(object, args));
    cache.set(key, pending);
    pending.catch(() => cache.delete(key));
  }
  return pending.then((result) => structuredClone(result));
}
