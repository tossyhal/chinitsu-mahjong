import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("起動ページからマニフェストとiOS用のホーム画面アイコンを参照する", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  expect(html).toContain(
    '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />',
  );
  expect(html).toContain(
    '<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />',
  );
  expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
});

type Icon = { src: string; sizes: string; type: string; purpose: string };

function readManifest() {
  return JSON.parse(
    readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"),
  ) as {
    id: string;
    name: string;
    short_name: string;
    start_url: string;
    scope: string;
    display: string;
    orientation: string;
    prefer_related_applications?: boolean;
    icons: Icon[];
  };
}

function pngSize(path: string) {
  expect(path).toMatch(/^\/icons\/[a-z0-9-]+\.png$/);
  const png = readFileSync(new URL(`../public${path}`, import.meta.url));
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(png.toString("ascii", 12, 16)).toBe("IHDR");
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
}

it("起動先に招待を含めず、単独ウインドウの向きを縦横に固定しない", () => {
  const manifest = readManifest();
  expect(manifest).toMatchObject({
    id: "/",
    name: "CHINITSU",
    short_name: "CHINITSU",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "any",
  });
  expect(manifest.prefer_related_applications ?? false).toBe(false);
});

it("通常・マスク対応とiOS用の各PNGが指定の寸法を持つ", () => {
  const { icons } = readManifest();
  for (const size of ["192x192", "512x512"]) {
    const icon = icons.find((candidate) => candidate.sizes === size);
    expect(icon).toBeDefined();
    expect(icon?.type).toBe("image/png");
    expect(icon?.purpose.split(/\s+/)).toEqual(expect.arrayContaining(["any", "maskable"]));
    expect(pngSize(icon!.src)).toBe(size);
  }
  expect(pngSize("/icons/apple-touch-icon.png")).toBe("180x180");
});
