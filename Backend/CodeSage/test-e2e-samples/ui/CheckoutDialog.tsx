// Harmless E2E fixture for Phase 3 Accessibility specialist verification (unused by runtime).

export interface CheckoutDialogProps {
  onConfirm: () => void;
}

export function CheckoutDialog(props: CheckoutDialogProps) {
  return (
    <div className="dialog">
      <input type="email" placeholder="Receipt email" />
      <div className="primary-action" onClick={props.onConfirm}>
        Confirm Order
      </div>
    </div>
  );
}
