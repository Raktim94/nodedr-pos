"use client";

import { useTranslation } from "@/components/I18nProvider";

const LOGO_MASK = "url(/raktim-ranjit.png) left center / contain no-repeat";

/** Maker's logo, drawn as a mask so it follows the text colour in light and dark themes. */
export function BrandFooter({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <a
      href="https://www.raktimranjit.com/"
      target="_blank"
      rel="noopener noreferrer"
      className={`flex flex-col items-start gap-1 text-foreground/60 hover:text-brand ${className ?? ""}`}
    >
      <span className="text-[10px] leading-none">{t("brand.developedBy")}</span>
      <span
        role="img"
        aria-label="Raktim Ranjit"
        className="inline-block h-9 bg-current"
        style={{ aspectRatio: "1140 / 377", WebkitMask: LOGO_MASK, mask: LOGO_MASK }}
      />
    </a>
  );
}
