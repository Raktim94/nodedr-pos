"use client";

import { Tag } from "lucide-react";
import { useToast } from "@/components/Toast";
import { useTranslation } from "@/components/I18nProvider";
import { useHardware } from "@/hooks/useHardware";
import { printLabel } from "@/lib/hardware/printing";

// Prints a product label on this till's label printer, or downloads the label
// file when none is set up.
export function LabelAction({ productId, name }: { productId: number; name: string }) {
  const { t } = useTranslation();
  const { show } = useToast();
  const [config] = useHardware();
  const label = `${t("inventory.zplLabel")} — ${name}`;
  const className = "text-foreground/40 hover:text-brand";
  const icon = <Tag className="h-4 w-4" aria-hidden="true" />;

  if (config.label.via === "download") {
    return (
      <a href={`/api/print/label/${productId}?language=${config.label.language}&copies=1`} download aria-label={label} title={t("inventory.zplLabel")} className={className}>
        {icon}
      </a>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={t("inventory.zplLabel")}
      className={className}
      onClick={() =>
        printLabel(productId).then(
          () => show(t("inventory.labelSent"), "success"),
          (err: Error) => show(err.message, "error")
        )
      }
    >
      {icon}
    </button>
  );
}
