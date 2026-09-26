# docker

## Mission

Change container build and runtime files so this service starts, stops, and serves traffic the way the repository already deploys it. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not decide that a process should be containerized.

## Activate when

The task changes a Dockerfile, ignore file, or compose service the repository already uses, or the runtime manifest already runs this component in a container.

## Do not activate when

The repo has no container build and the task did not ask for one. Do not containerize a library, a migration, or a one-off script by default. Do not deploy to a cloud account from this skill.

## Repository discovery

Read the existing Dockerfile, ignore file, and compose file before editing.

- Base image and whether the build is multi-stage.
- Package manager and lockfile copied before the install.
- User the process runs as.
- Exposed port and the env vars the process requires.
- Healthcheck command, if any.
- Compose service name, depends_on, volumes, and networks.
- Whether the preview runtime builds this image or only runs a declared command.
- .dockerignore contents. Confirm secrets and build output are excluded.

Match that layout.

## Existing-project preservation rules

Preserve the base image family and the entrypoint style. Do not switch Alpine to Debian, or a script entrypoint to a new process supervisor, unless the task is that change.

Do not pin a newer major base image that the current app has not been built with. Pin the same major the file already pins, and avoid `latest`.

Do not add host networking, privileged mode, or a docker socket mount. Do not copy the repo's compose into a production cluster spec.

Keep the existing service names. Other files and the preview manifest refer to them.

## Decision framework

1. Is there already a Dockerfile for this process? Edit it.
2. What must be in the final image, and what is only needed to compile?
3. Which user can read the app files and bind the port?
4. How does the process hear SIGTERM?
5. Which port and health signal does compose or the preview already expect?
6. Which env vars are runtime configuration, not build-time secrets?

## Implementation playbook

Prefer a multi-stage build when the repo already builds that way or the toolchain should not ship in the runtime image.

- Put the dependency install in its own layer, copying the lockfile before the rest of the source, so source edits do not reinstall dependencies.
- Copy only the directories the build needs. Do not `COPY . .` if the Dockerfile already copies specific paths.
- Set `WORKDIR` and stick to it.
- Run as a non-root user if the current image does. Create the user in the image. Grant write access only to the directories the process writes (cache, tmp).
- Use the lockfile install (`npm ci`, `pip install -r` with hashes, or the repo's exact command). Do not `npm install` inside the image if the repo uses a clean install.
- Configure the listen address to `0.0.0.0` and the port the compose file publishes. A process bound to 127.0.0.1 is unreachable from outside the container.
- PID 1 must receive signals. Use the repo's init or `exec` form of `CMD` / `ENTRYPOINT` so the app is not a child of a shell that ignores SIGTERM. Prefer the JSON exec form.
- On SIGTERM, stop accepting work, finish or drop in-flight requests the way the process already does, and exit. Do not trap the signal and ignore it.
- A healthcheck hits the existing health endpoint or command. It must fail when the process cannot serve, not merely when the container is running. Give it a start period if the app is slow to boot. Do not curl a URL the image does not have a client for unless that client is already installed.
- Do not bake secrets into layers. Pass runtime secrets through the environment or the secret mount the compose file already uses. Build secrets use BuildKit mounts if the repo already uses them.

.dockerignore:

- Exclude `.git`, dependencies installed on the host, test output, `.env` files with secrets, and local credentials.
- Do not exclude a file the Dockerfile copies.

Compose:

- `depends_on` is start order, not readiness, unless a healthcheck condition is already the repo's style. If you need readiness, use the existing healthcheck condition.
- Named volumes for data the repo persists. Do not mount the whole source over the image unless this is the documented dev compose.
- Resource limits stay as the compose file sets them. Do not remove limits to hide a leak.
- The preview runtime may forbid privileged options and host mounts. Stay inside the options the current preview file uses.

## Architecture patterns

One process per container. A worker and a web server are two services if the repo already splits them. Do not start both from one shell script unless that script is the current entrypoint.

The image is built from the lockfile and source. Configuration that changes per environment is runtime env, not a rebuilt image per tenant.

## Security / correctness rules

- Do not copy secrets, cloud credentials, or `.env` into the image. A later layer `rm` does not remove the secret from an earlier layer.
- Do not run as root unless the current image must and the task is not able to add a user. Binding privileged ports is not a reason to stay root if the port is above 1024 or you can grant the capability the repo grants.
- Do not add `--privileged`, docker.sock, or host PID.
- Pin base images by digest or by the version tag the file already trusts. Do not use `latest`.
- Package installs do not curl a script from the network into a shell if the repo installs packages from its lockfile.
- The runtime user cannot write the application code directory.

## Performance considerations

- Order layers from least volatile to most: base, dependencies, source.
- Do not leave package caches in the final image (`apt` lists, npm cache) unless the runtime needs them.
- Multi-stage copies the built artifact, not the compiler.
- `.dockerignore` is part of cache correctness and context size. A missing ignore that includes `.git` or `node_modules` makes builds slow and non-deterministic.
- Do not set the compose CPU limit below what the process needs to start if the file already has a known-good limit.

## Common failure modes

- The container exits immediately because the entrypoint path is wrong or the config env is missing.
- The healthcheck uses a tool that is not in the runtime image, so the service stays unhealthy.
- The app listens on localhost and the published port never accepts connections.
- A native module was built for the host and copied into a different base image.
- Permission denied writing a cache directory as the non-root user.
- SIGTERM is swallowed by a shell-form CMD, so the orchestrator kills the container after the grace period.
- `COPY . .` included a secret file that was not ignored.
- A volume mount hides the files the image built.
- depends_on marks the database started before it accepts connections, and the app crashes on boot with no retry the repo already has.

## Debugging strategy

- Exit code 0 immediately: the command finished. The process is not a long-running server. Fix CMD.
- Exit code 127: the binary is not in PATH or not copied into the runtime stage.
- Unhealthy: run the healthcheck command inside the image. Missing curl or wget is an image bug, not an app bug.
- Connection refused on the published port: check the listen address and the container port, not only the host port.
- Permission denied: inspect the user and the directory mode. Grant the specific directory, do not switch to root.
- The app works locally and not in the image: compare Node or Python versions and the files actually copied. A missing lockfile install is the usual gap.
- The container ignores stop: switch shell-form CMD to exec form so the process is PID 1 or is started under the repo's init.
- Preview rejects the file: remove options the preview manifest does not allow. Do not weaken the preview policy.

Read the container logs for the failing service. Do not rebuild with `--no-cache` until the log names the missing file or module.

## Verification

Run the repo's image build or compose config command for the service you changed.

Then confirm:

- The container stays running and the process is the app, not a shell that exited.
- The published port accepts a connection and the healthcheck command succeeds inside the image.
- A required env var that is missing fails in the way the app already fails, and a present test value lets it boot.
- Stopping the container delivers SIGTERM and the process exits without requiring a kill.
- The image does not contain a copied `.env` secret. Search the build context ignore list.
- The runtime user is the non-root user when the Dockerfile creates one.

Do not call a registry push a verification of the Dockerfile.

## Completion criteria

- The Dockerfile builds from the repo's lockfile and base image.
- The runtime process is PID 1 or under the existing init, and it handles SIGTERM.
- The listen port matches compose.
- Secrets are not in image layers.
- The process does not run as root when the image already has a user.
- The build or compose config check ran, or the task states why it could not.

## References

- Dockerfile reference for the builder the repo uses, and the compose spec for the compose file version in the repo.
- The existing Dockerfile overrides generic samples.

## Dockerfile

Structure the stages so the runtime image contains the artifact and the runtime dependencies only.

- Builder stage: toolchain, install from the lockfile, compile.
- Runtime stage: same OS family as the artifact needs, copy the artifact with `--from` and `--chown` to the runtime user.
- Do not copy the entire builder filesystem.

Pin the base tag. If the file uses a digest, update the digest only when the task is a base-image bump, and keep the tag comment the repo uses.

Environment:

- `ENV` for defaults that are not secret and that the app documents.
- Secrets and per-environment values are injected at run time.
- `ARG` is visible in the image history. Do not pass a secret as `ARG` unless it is a BuildKit secret mount the repo already uses.

The `USER` instruction comes after files are copied and chowned. A later `COPY` as root creates root-owned files the user cannot read. Set ownership on copy.

`EXPOSE` documents the port. It does not publish it. Compose `ports` publishes it.

## Compose and runtime

Edit the service that already represents this process.

- `ports` map host to container. The container port is the one the process binds.
- `environment` and `env_file` follow the current file. Do not commit a secret env file. `env_file` should point at a gitignored file if the repo does that, or at the example file with placeholders.
- Volumes mount data directories, not the application code, in the production-like compose. Dev compose may mount source. Do not change one into the other.
- Networks: attach the service to the network the callers use. Do not use host network.
- Healthcheck interval and retries stay in the range of the other services. A healthcheck that runs a heavy migration is wrong. Hit the health route.
- Restart policy stays the repo's policy. Do not set `unless-stopped` on a one-shot migration container.

Preview constraints: if the preview runtime only allows a declared command, port, and image, do not add devices, extra capabilities, or bind mounts of the host filesystem.

## Secrets and users

Create one system user for the process. The home or work directory is writable only where needed.

Filesystem:

- Application files are readable, not writable, by the runtime user.
- Temp and upload directories are writable and not the same as the code directory.
- Do not chmod 777 a directory to fix a permission error.

Secrets at run time:

- Environment variables the orchestrator injects.
- Files mounted at a path the app already reads, mode 0400, owned by the user.
- Do not echo secrets in an entrypoint script.

An entrypoint that waits for the database may exist. Use it. Do not add a busy loop without a timeout if the repo's entrypoint already waits with a timeout.
