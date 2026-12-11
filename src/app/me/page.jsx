import { GuestTransfer } from "@/components/tools/transfer/guest-transfer";
import { twoFactorEnabled } from "@/lib/login";
import { guestChat } from "@/lib/transfer/access";
import { SELF_IP, autoDeleteOn } from "@/lib/transfer/store";

export const dynamic = "force-dynamic";

export const metadata = {
  title: { absolute: "Send to admin" },
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Your own link. Attach files and write a note on any device, then confirm with the app
 * password as you send. It lands in the admin's Me chat and only opens this chat, never the app.
 */
export default async function SelfPage() {
  const [chat, autoDelete] = await Promise.all([guestChat(), autoDeleteOn()]);
  return (
    <GuestTransfer self started={chat?.ip === SELF_IP} autoDelete={autoDelete} twoFactor={twoFactorEnabled()} />
  );
}
