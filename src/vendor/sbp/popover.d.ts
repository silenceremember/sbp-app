export function consumePopoverToggle(anchor: HTMLElement): boolean;
export function bindPopover(
  element: HTMLElement,
  anchor: HTMLElement,
  options?: {
    align?: "start" | "end";
    minWidth?: number;
    maxHeight?: number;
    beside?: HTMLElement;
    onClose?: () => void;
  },
): {
  open(): void;
  close(focus?: boolean): void;
  position(): void;
  destroy(): void;
  readonly isOpen: boolean;
};
