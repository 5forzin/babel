export function Switch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  title
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      data-checked={checked ? "true" : "false"}
      onClick={() => onChange(!checked)}
      className="babel-switch"
    >
      <span aria-hidden="true" className="babel-switch__thumb" />
    </button>
  );
}
