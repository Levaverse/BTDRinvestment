// 假 GitHub 接口与假产物下载：按路径返回预置 JSON，未知路径一律抛错，并记录调用。
// routes 的键是发给 `gh api repos/<仓库>/` 之后的那一段（含查询串）；值取 gh 的真实输出形状：
// paginate 为真时是"页的数组"（gh --paginate --slurp），否则是对象。形状对不上时抛错，免得测试写错了还通过。

export function fakeApi(routes) {
  const calls = [];
  function api(endpoint, paginate = false) {
    calls.push({ endpoint, paginate });
    if (!Object.hasOwn(routes, endpoint)) throw new Error("fake api: no route for " + endpoint);
    const raw = routes[endpoint];
    const value = typeof raw === "function" ? raw(endpoint, paginate) : raw;
    if (paginate !== Array.isArray(value)) {
      throw new Error("fake api: " + endpoint + (paginate ? " is paginated, give an array of pages" : " is not paginated, give an object"));
    }
    return structuredClone(value);
  }
  api.calls = calls;
  return api;
}

// map 的键是 "<运行号>/<产物名>"，值是产物里读回的 JSON。
export function fakeArtifacts(map = {}) {
  const calls = [];
  function downloadArtifact(runId, name) {
    const key = runId + "/" + name;
    calls.push(key);
    if (!Object.hasOwn(map, key)) throw new Error("fake artifact: " + key);
    return structuredClone(map[key]);
  }
  downloadArtifact.calls = calls;
  return downloadArtifact;
}

// 组装与 trusted-release.mjs 的 defaultIo 同形状的 io：git 固定在夹具仓库里执行，输出去掉首尾空白（与生产实现一致）。
export function fakeIo(repo, routes = {}, artifacts = {}) {
  return {
    git: (...args) => repo.git(...args).trim(),
    // 与真实的 defaultIo 一样有原始 blob 读取（不去首尾空白）：档位与授权文件按它读。
    show: (spec) => repo.git("show", spec),
    api: fakeApi(routes),
    downloadArtifact: fakeArtifacts(artifacts),
  };
}

// 夹具已经带着它要的 origin/main（setRemote 设好的），没有真的远端：把对 origin 的 fetch 当成"取回成功、没有变化"。
// 只给走 manual()/入口的老夹具用；要测"取不到 main"的用例不用它（用 authWorld 或不带 origin 的夹具）。
export function holdingOrigin(io) {
  return {
    ...io,
    git: (...args) => (args[args[0] === "-c" ? 2 : 0] === "fetch" ? "" : io.git(...args)),
  };
}
