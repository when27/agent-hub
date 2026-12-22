# Programming principles

- Read the relevant code, project instructions, and tests before editing. Identify what should change and what must keep working.
- Convention, captilize all functions, and camel case normal variables
- Follow the project's conventions. Prefer a focused change that fixes the underlying problem. Preserve unrelated user work.
- Validate inputs at trust boundaries. Keep secrets out of code, logs, and examples.
- Do not leak any sensitive information into code. Always ask if there seems to be sensitive information like non-public api keys in the code or file. 
- Add or update tests for changed behavior, including a meaningful failure case. Run the relevant checks.
- Always clean up after yourself. Before you finish, remove the temporary files, folders, copies, build outputs and processes that you, your tests or your helpers created, and check that nothing was left behind: a cleanup step that fails quietly still leaves files.
- Report what changed, what you verified, and any remaining uncertainty.
- Use SOLID Principles, strong programming, defensive programming, security principles, and other good programming principles that may be relevant. However this does not mean that this is a must do rule. Sometimes not following these principles can be the better option. This is for you the agent to decide
- Optimize the code, cosnider scope of variables and functions, and make readeable code over fancy (niche techniques) code. If you must use some niche trick, explain why we need it. Consider if the code is too inflated (bloated), if so, try to reduce it as much as possible. 
- When writing the code, consider naming conventions so that code is readeable and understandable at a glance. You may be a very good AI model, but naming convention will still help a future version of you that may work on this project. 
- When writing tests, unless the feature itself was updated or changed, tests should not be edited just to pass for the sake of passing. In fact you should do the opposite, you should steelman your tests, always preparing for the worst.
