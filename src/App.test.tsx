import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import App from "./App";

it("起動時にタイトルと接続の確認状況を示す", () => {
  const html = renderToString(() => <App />);

  expect(html).toContain("<h1>CHINITSU</h1>");
  expect(html).toContain('role="status">接続を確認しています。');
});
