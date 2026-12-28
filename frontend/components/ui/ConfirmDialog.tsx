"use client";

import { useCallback, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
}

// In-app replacement for window.confirm(). Built on Modal so it is styled,
// traps focus, closes on Escape, and does not block the barcode scanner.
export function ConfirmDialog({ title, message, confirmLabel, cancelLabel, destructive = false, onConfirm, onCancel }: ConfirmOptions & { onConfirm: () => void; onCancel: () => void }) {
  return (
    <Modal title={title} onClose={onCancel} size="sm">
      <div className="flex flex-col gap-5">
        <p className="text-sm text-foreground-muted">{message}</p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onCancel}>{cancelLabel}</Button>
          <Button variant={destructive ? "danger" : "primary"} onClick={onConfirm}>{confirmLabel}</Button>
        </div>
      </div>
    </Modal>
  );
}

// Promise-style confirm: `const ok = await ask({...})`, then render `dialog`
// somewhere in the component. `open` is true while the dialog is showing.
export function useConfirm() {
  const [request, setRequest] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const ask = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        resolver.current = resolve;
        setRequest(options);
      }),
    []
  );

  function settle(ok: boolean) {
    resolver.current?.(ok);
    resolver.current = null;
    setRequest(null);
  }

  const dialog = request ? (
    <ConfirmDialog {...request} onConfirm={() => settle(true)} onCancel={() => settle(false)} />
  ) : null;

  return { ask, dialog, open: request !== null };
}
