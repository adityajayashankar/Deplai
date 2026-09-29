# Request changes

When an application is **Ready**, describe the change you want in natural language. DeplAI modifies the existing application rather than starting from scratch.

Example:

> Make the homepage darker and show four products per row.

## What happens

1. You send the change from the conversation in **Modify** mode.
2. DeplAI starts from the finished application version.
3. The previous version remains available.
4. The updated application becomes a new saved version.
5. DeplAI runs the application again and performs its normal quality checks.

You can keep requesting changes as long as a finished version exists and nothing else is currently building in that conversation.

## Tips

- Ask for one coherent change at a time when the first result missed a detail.
- Mention the screen or workflow (“on the homepage”, “in the admin list”).
- Attach a file from **Files** as context when the change is about a specific page.

If the conversation is still building, wait until it finishes. If the latest build failed, [Fix](ask-deplai-to-fix.md) or [Retry](retry-a-build.md) before Modify.

Related: [Modify an existing application](modify.md) | [Writing a good request](writing-a-good-request.md)
