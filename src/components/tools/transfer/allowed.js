"use client";

import { toast } from "sonner";
import { refusal } from "@/lib/transfer/constants";

/** Leaves out files the chat does not take for now, and says which and why. */
export function allowedFiles(fileList) {
  const refused = new Map();
  const files = Array.from(fileList ?? []).filter((file) => {
    const reason = refusal(file);
    if (reason) refused.set(reason, [...(refused.get(reason) ?? []), file.name]);
    return !reason;
  });
  refused.forEach((names, reason) => {
    const rest = names.length > 3 ? ` and ${names.length - 3} more` : "";
    toast.error(reason, { description: `Left out: ${names.slice(0, 3).join(", ")}${rest}` });
  });
  return files;
}
