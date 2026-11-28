// 环境版本定义：三版渐进补全浏览器/JS 宿主 API。
// 每个环境是「对象树 + 白名单属性/方法」的声明，供 proxy-observer 搭建可观测的 globalThis。

export const ENV_VERSIONS = ["v1", "v2", "v3"];

export const V1 = {
  objects: ["window", "self", "navigator", "location", "document"],
  props: {
    window: ["self", "navigator", "location", "document", "name", "top", "parent"],
    self: ["window", "navigator", "location", "document"],
    navigator: ["userAgent", "platform", "language", "languages", "onLine", "appVersion"],
    location: ["href", "protocol", "host", "hostname", "port", "pathname", "search", "hash", "origin", "reload", "assign", "replace"],
    document: ["title", "referrer", "readyState", "cookie", "getElementById", "querySelector", "createElement"],
  },
};

export const V2 = {
  objects: ["window", "self", "navigator", "location", "document", "screen", "performance", "localStorage", "sessionStorage"],
  props: {
    window: ["self", "navigator", "location", "document", "name", "top", "parent"],
    self: ["window", "navigator", "location", "document"],
    navigator: ["userAgent", "platform", "language", "languages", "onLine", "appVersion"],
    location: ["href", "protocol", "host", "hostname", "port", "pathname", "search", "hash", "origin", "reload", "assign", "replace"],
    document: ["title", "referrer", "readyState", "cookie", "getElementById", "querySelector", "createElement"],
    screen: ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"],
    performance: ["now", "timeOrigin", "getEntries", "getEntriesByType", "mark", "measure"],
    localStorage: ["getItem", "setItem", "removeItem", "clear", "key", "length"],
    sessionStorage: ["getItem", "setItem", "removeItem", "clear", "key", "length"],
  },
};

export const V3 = {
  objects: ["window", "self", "navigator", "location", "document", "screen", "performance", "localStorage", "sessionStorage", "HTMLElement", "EventTarget"],
  props: {
    window: ["self", "navigator", "location", "document", "name", "top", "parent"],
    self: ["window", "navigator", "location", "document"],
    navigator: ["userAgent", "platform", "language", "languages", "onLine", "appVersion"],
    location: ["href", "protocol", "host", "hostname", "port", "pathname", "search", "hash", "origin", "reload", "assign", "replace"],
    document: ["title", "referrer", "readyState", "cookie", "getElementById", "querySelector", "createElement", "querySelectorAll", "createTextNode", "addEventListener", "removeEventListener", "body", "head", "documentElement"],
    screen: ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"],
    performance: ["now", "timeOrigin", "getEntries", "getEntriesByType", "mark", "measure"],
    localStorage: ["getItem", "setItem", "removeItem", "clear", "key", "length"],
    sessionStorage: ["getItem", "setItem", "removeItem", "clear", "key", "length"],
    HTMLElement: ["innerHTML", "textContent", "style", "className", "id", "setAttribute", "getAttribute", "appendChild", "removeChild"],
  },
};

export function getEnvironment(version) {
  if (version === "v1") return V1;
  if (version === "v2") return V2;
  if (version === "v3") return V3;
  throw new Error("unknown env version: " + version);
}

export function defaultValueFor(target, property) {
  if (target === "navigator" && property === "userAgent") return "Mozilla/5.0 (compatible; js-runtime-lab)";
  if (target === "performance" && property === "now") return () => 0;
  if (target === "localStorage" || target === "sessionStorage") {
    if (property === "getItem") return () => null;
    if (property === "setItem") return () => {};
    if (property === "removeItem") return () => {};
    if (property === "clear") return () => {};
    if (property === "key") return () => null;
    if (property === "length") return 0;
  }
  return undefined;
}
