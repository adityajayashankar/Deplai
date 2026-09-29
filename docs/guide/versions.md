# Application versions

An **application version** (also called a saved version, build version, or revision in the inspector) is a snapshot of generated source DeplAI kept during a build or repair.

Significant build and repair operations create saved versions. That lets DeplAI:

- preserve earlier work
- show build history in the conversation
- compare changes when the inspector supports Diff
- start a [modification](modify.md) from an existing finished version
- rebuild a preview from saved source

## What you see

The inspector may show a short version identifier so you can tell versions apart. Use it as a label, not as something you need to copy into requests.

Each preview is meant to run from an exact saved version of your application, so the code you inspect matches the application you are viewing.

## History across builds

A conversation can contain several builds. Each build has its own versions. Fixing a failed build starts from that build’s stored source; the failed build remains available to inspect.

Modifying a Ready application creates a **new** saved version. The previous Ready version is not overwritten.

Related: [Files](files.md) | [Projects and history](projects-and-history.md) | [FAQ](glossary.md#what-happens-to-previous-versions)
