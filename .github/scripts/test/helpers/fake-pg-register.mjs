// 用法：node --import <本文件的 file URL> <脚本>。之后脚本里的 import("pg") 得到 fake-pg.mjs。
import { register } from "node:module";

register("./fake-pg-hooks.mjs", import.meta.url);
