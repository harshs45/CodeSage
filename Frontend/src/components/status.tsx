export function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  const style = ["completed", "succeeded", "published", "success", "full"].includes(normalized)
    ? "border-[#315541] bg-[#17251f] text-[#79c99a]"
    : ["failed", "failure", "critical", "interrupted", "aborted", "high"].includes(normalized)
      ? "border-[#57343a] bg-[#28191d] text-[#df8b95]"
      : [
            "active",
            "in_progress",
            "pending",
            "partial",
            "medium",
            "budget_skipped",
            "superseded",
          ].includes(normalized)
        ? "border-[#5c5031] bg-[#292316] text-[#ddb96b]"
        : "border-[#303646] bg-[#191c25] text-[#adb4c2]";
  return (
    <span
      className={`inline-flex rounded-full border px-2 py-1 text-[10px] font-medium capitalize ${style}`}
    >
      {status.replace(/_/g, " ")}
    </span>
  );
}
