import { useEffect, useState } from "react";
import QRCode from "qrcode";

/** QR code of an address, to be scanned from the sofa. Takes its space only once it is drawn. */
export function QrCode({ value, label }: { value: string; label: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, { margin: 1, width: 360 })
      .then((url) => !cancelled && setSrc(url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [value]);
  return src ? <img src={src} alt={label} className="h-[14rem] w-[14rem] rounded-[1rem] bg-white" /> : null;
}
