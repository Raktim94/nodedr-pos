// Bridge to the ShopRetto Android app (android/). The app injects
// `ShopRettoAndroid` into the shop's own origin only; in a normal browser it
// is absent and everything here is unused.
interface Bridge {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

const bridge = (): Bridge | undefined => (typeof window === "undefined" ? undefined : (window as unknown as { ShopRettoAndroid?: Bridge }).ShopRettoAndroid);

export const isNativeApp = () => Boolean(bridge());

const waiting = new Map<number, { resolve: (v: string) => void; reject: (e: Error) => void }>();
let nextId = 0;

/** scan -> the barcode ("" if closed); pickPrinter -> its name; print -> "ok". */
export function callNative(action: "scan" | "pickPrinter" | "print", data?: string): Promise<string> {
  const b = bridge();
  if (!b) return Promise.reject(new Error("Not running in the ShopRetto app"));
  b.onmessage = (event) => {
    const reply = JSON.parse(event.data) as { id: number; ok: boolean; result: string };
    const call = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.ok) call?.resolve(reply.result);
    else call?.reject(new Error(reply.result));
  };
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    b.postMessage(JSON.stringify({ id, action, data }));
  });
}
