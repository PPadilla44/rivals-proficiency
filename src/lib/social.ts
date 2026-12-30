import type { Metadata } from "next";

// A page that sets its own `openGraph` or `twitter` replaces the site-wide ones from the layout completely (Next merges
// metadata one level deep), which also drops the preview image. Pages that set their own title and description build
// their link-preview cards here so the image, site name and large card come along every time.
const IMAGE = "/opengraph-image";
const IMAGE_ALT = "Proficiency Board: a Marvel Rivals proficiency tracker showing every hero's rank and level";

export function socialCards(title: string, description: string, path: string): Pick<Metadata, "openGraph" | "twitter"> {
  return {
    openGraph: {
      title,
      description,
      url: path,
      siteName: "Proficiency Board",
      type: "website",
      images: [{ url: IMAGE, width: 1200, height: 630, alt: IMAGE_ALT }],
    },
    twitter: { card: "summary_large_image", title, description, images: [IMAGE] },
  };
}
