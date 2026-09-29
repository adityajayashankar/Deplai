# Retry a build

**Retry** starts another attempt to build the application from the existing product request.

Use Retry when the latest request already reached a specification, the conversation is stopped or paused, and you want a new attempt—not a continuation of the failed source.

Retry creates a **new build** in the same conversation. Earlier builds stay available to inspect.

## When to use Retry

- You want another build attempt from the same accepted request.
- The latest request is the one you still want.
- You do not need DeplAI to start from the failed source specifically.

Retry is refused while a build is running, after a build is already **Ready**, and when a newer request never reached a specification. In those cases, wait, use [Modify](modify.md), or send the request again.

## Retry versus Fix versus Modify

| Action | Starts from | Use when |
| --- | --- | --- |
| **Retry** | The accepted product request | Another attempt at the same request |
| **Ask DeplAI to fix** | The unsuccessful build and its failure information | Continue repairing that build |
| **Modify** | A Ready application version plus a new request | Change an application that already exists |

Related: [Ask DeplAI to fix](ask-deplai-to-fix.md) | [Modify](modify.md) | [Troubleshooting](troubleshooting.md)
