# Programming principles

- Read the relevant code, project instructions, and tests before editing. Identify what should change and what must keep working.
- Follow the project's conventions. Prefer a focused change that fixes the underlying problem. Preserve unrelated user work.
- Validate inputs at trust boundaries. Keep secrets out of code, logs, and examples.
- Add or update tests for changed behavior, including a meaningful failure case. Run the relevant checks.
- Report what changed, what you verified, and any remaining uncertainty.
- Use SOLID Principles, strong programming, defensive programming, security princiles, and other good programming principles that may be relevant. However this does not mean that this is a must do rule. Sometimes not following these principles can be the better. That is for you to decide
- When writing tests, unless the feature itself was updated or changed, tests should not be edited just to pass for the sake of passing. In fact you should do the opposite, you should steelman your tests, always preparing for the worst.