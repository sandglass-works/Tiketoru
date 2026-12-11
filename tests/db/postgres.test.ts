import { expect, it } from "vitest";
import { localHost } from "../../scripts/db/local.ts";
import { testDatabaseName } from "./postgres.ts";

it("ローカルの TCP 接続だけを許す", () => {
  expect(localHost("localhost")).toBe("127.0.0.1");
  expect(localHost("127.0.0.1")).toBe("127.0.0.1");
  expect(localHost("::1")).toBe("::1");
  expect(() => localHost("db.example.com")).toThrow("ループバック");
});

it("作成・削除できる DB 名はこのテスト用に生成した形式だけ", () => {
  const valid = "tiketoru_test_0123456789abcdef0123456789abcdef";
  expect(testDatabaseName(valid)).toBe(valid);
  for (const invalid of ["postgres", "template1", "tiketoru_test_", valid + '"']) {
    expect(() => testDatabaseName(invalid)).toThrow("テスト用");
  }
});
