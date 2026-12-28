import Image from "next/image";

/** ShopRetto logo lockup, with light-on-dark artwork for the dark theme. */
export function Wordmark({ className = "" }: { className?: string }) {
  return (
    <>
      <Image src="/wordmark.png" alt="ShopRetto" width={900} height={147} priority className={`h-auto in-data-[theme=dark]:hidden ${className}`} />
      <Image src="/wordmark-dark.png" alt="ShopRetto" width={900} height={147} priority className={`hidden h-auto in-data-[theme=dark]:block ${className}`} />
    </>
  );
}
