# Change log

## 0.11.0 (2026-12-25)

This version is about **runs of parts**: a change is split up, and each part is checked by itself.

- `agent-hub parts` shows a run and what each part is waiting for.
- A part that fails stops only itself. The others go on, and you decide what happens to the one that failed: try it again, leave it out or do it yourself.
- The [guide](https://example.com/agent-hub/parts) explains every step.

### Fixed

- Closing the window no longer stops a helper that is still at work.
- A long path such as `src/checkout/fields/saved-cards/validation/expiry-date-of-the-card.js` no longer pushes the time out of a card.

## 0.10.0 (2026-12-23)

Harness Hub got a menu for the right mouse button.

1. Click a card with the right mouse button.
2. Choose **Pin here** to keep it where it is.
3. Choose a colour to find it again.

```
npm install -g agent-hub
agent-hub gui
```

### Changed

- Updates of your agent apps start when Harness Hub opens.

## 0.9.1 (2026-12-22)

- The search answers faster in big projects.

## 0.9.0 (2026-12-22)

- Settings can be saved while an update runs.
