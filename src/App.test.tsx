import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import App from "./App";

it("shows the temporary start screen", () => {
  const html = renderToString(() => <App />);

  expect(html).toContain("<h1>CHINITSU</h1>");
  expect(html).toContain("対局機能は開発中です。");
});
