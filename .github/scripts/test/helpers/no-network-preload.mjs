// 用法：node --import <本文件的 file URL> ...。把全局 fetch 与 net.Socket 的 connect 换成一被调用就抛 network-at-import 的函数，
// 用来证明导入某个模块不发网络请求（import-pure-cases.mjs）。
import net from "node:net";

const refuse = () => {
  throw new Error("network-at-import");
};

globalThis.fetch = refuse;
net.Socket.prototype.connect = refuse;
