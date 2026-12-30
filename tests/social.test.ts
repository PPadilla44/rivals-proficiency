import { describe, expect, it } from "vitest";
import { socialCards } from "@/lib/social";
import { existsSync, readFileSync } from "node:fs";

describe("link preview cards", () => {
  const cards = socialCards("A title", "A description", "/somewhere");

  it("carries the preview image, site name and large card", () => {
    const og = cards.openGraph as { images?: { url: string; width: number; height: number }[]; siteName?: string; url?: string };
    expect(og.images?.[0]).toMatchObject({ url: "/opengraph-image", width: 1200, height: 630 });
    expect(og.siteName).toBe("Proficiency Board");
    expect(og.url).toBe("/somewhere");
    const tw = cards.twitter as { card?: string; images?: string[] };
    expect(tw.card).toBe("summary_large_image");
    expect(tw.images).toEqual(["/opengraph-image"]);
  });

  it("points at an image that exists", () => {
    expect(existsSync("src/app/opengraph-image.tsx")).toBe(true);
  });

  it("is used by every page that sets its own title and description for sharing", () => {
    // A page that writes its own openGraph or twitter object loses the layout's image, so these pages must use the helper.
    for (const file of ["src/app/calculator/page.tsx", "src/app/ranks/page.tsx"]) {
      const src = readFileSync(file, "utf8");
      expect(src, file).toContain("socialCards(");
      expect(src, file).not.toMatch(/openGraph:\s*\{/);
      expect(src, file).not.toMatch(/twitter:\s*\{/);
    }
  });
});
