// Sends receipts, labels and the drawer pulse wherever this till is set up to.
import { api } from "@/lib/api";
import { loadHardware, type DirectVia, type HardwareConfig } from "./config";
import { DRAWER_KICK, fromBase64, rasterBytes, testSlip, toBase64 } from "./escpos";
import { renderReceipt, type ReceiptBlock } from "./renderReceipt";
import { isBrowserVia, writeDevice } from "./transports";

interface ReceiptDocument {
  bytes: string;
  blocks: ReceiptBlock[];
  drawer: boolean;
}

export async function printReceiptDirect(invoiceId: number, via: DirectVia, shopWidth: number, config: HardwareConfig = loadHardware()) {
  const paper = (config.receipt.width || shopWidth) === 58 ? 58 : 80;
  const onServer = via === "usb" || via === "network";
  if (onServer && !config.receipt.image) {
    await api.post(`/print/${invoiceId}/${via}`, { width: paper });
    return;
  }
  const doc = await api.get<ReceiptDocument>(`/print/${invoiceId}/document?width=${paper}${config.receipt.image && onServer ? "&open=0" : ""}`);
  if (config.receipt.image) {
    const image = await renderReceipt(doc.blocks, paper);
    if (onServer) {
      await api.post("/print/raster", { via, width: image.width, height: image.height, data: toBase64(image.pixels), drawer: true, invoiceId });
    } else if (isBrowserVia(via)) {
      await writeDevice(via, "receipt", rasterBytes(image.pixels, image.width, doc.drawer), config.receipt);
    }
  } else if (isBrowserVia(via)) {
    await writeDevice(via, "receipt", fromBase64(doc.bytes), config.receipt);
  }
}

// Opens the drawer: with invoiceId the one automatic open of a new cash bill,
// without it a manual open, which needs the "drawer" permission. The server
// decides and records it either way.
export async function kickDrawer(via: DirectVia | "browser", invoiceId?: number, config: HardwareConfig = loadHardware()) {
  // With browser-dialog printing the drawer hangs off the server's USB printer.
  if (isBrowserVia(via)) {
    const { opened } = await api.post<{ opened?: boolean }>("/print/drawer", { via: "device", invoiceId });
    if (opened !== false) await writeDevice(via, "receipt", DRAWER_KICK, config.receipt);
  } else await api.post("/print/drawer", { via: via === "network" ? "network" : "usb", invoiceId });
}

export async function printTest(via: DirectVia, config: HardwareConfig) {
  if (isBrowserVia(via)) await writeDevice(via, "receipt", testSlip(), config.receipt);
  else await api.post("/print/test", { via });
}

export async function printLabel(productId: number, config: HardwareConfig = loadHardware()) {
  const { via, language } = config.label;
  if (via === "download") return;
  if (!isBrowserVia(via)) {
    await api.post("/print/label", { productId, language, via });
    return;
  }
  const res = await fetch(`/api/print/label/${productId}?language=${language}&copies=1`, { credentials: "include" });
  if (!res.ok) throw new Error("Could not build the label");
  await writeDevice(via, "label", new Uint8Array(await res.arrayBuffer()), config.label);
}
