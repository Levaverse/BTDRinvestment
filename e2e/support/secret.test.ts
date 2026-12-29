import { describe, expect, it } from "vitest";
import { fillSecret, setInputValue } from "./secret";

// 地基返修（a5 F2）：口令和动态码不经 locator.fill（它的报告步骤标题带着值）。
class FakeInputBase extends EventTarget {
  stored = "";
  setterCalls = 0;
  get value(): string {
    return this.stored;
  }
  set value(v: string) {
    this.stored = v;
    this.setterCalls += 1;
  }
}
// 原型上没有 value 描述符时（例如再派生一层），退回普通赋值。
class DerivedInput extends FakeInputBase {}

describe("fillSecret", () => {
  it("在页面里用原生 setter 写值，并冒泡 input、change 两个事件", () => {
    const el = new FakeInputBase();
    const seen: Array<[string, boolean]> = [];
    for (const type of ["input", "change"]) el.addEventListener(type, (e) => seen.push([e.type, e.bubbles]));
    setInputValue(el as unknown as Element, "123456");
    expect(el.value).toBe("123456");
    expect(el.setterCalls).toBe(1);
    expect(seen).toEqual([["input", true], ["change", true]]);
  });

  it("原型上找不到 setter 时退回普通赋值，事件照发", () => {
    const el = new DerivedInput();
    let inputs = 0;
    el.addEventListener("input", () => (inputs += 1));
    setInputValue(el as unknown as Element, "654321");
    expect(el.value).toBe("654321");
    expect(inputs).toBe(1);
  });

  it("只走 evaluate、不调用 fill，值作为 evaluate 的参数传进页面", async () => {
    const calls: Array<{ fn: unknown; arg: unknown }> = [];
    const locator = {
      evaluate: async (fn: unknown, arg: unknown) => {
        calls.push({ fn, arg });
      },
      fill: () => {
        throw new Error("不该调用 fill");
      },
    };
    await fillSecret(locator as never, "s3cret-token");
    expect(calls).toEqual([{ fn: setInputValue, arg: "s3cret-token" }]);
  });

  it("页面里执行的函数不引用外部变量（Playwright 按源码序列化后在浏览器里运行）", () => {
    const source = setInputValue.toString();
    for (const outside of ["fillSecret", "require(", "import("]) expect(source).not.toContain(outside);
  });
});
