# Chromium for report PDFs

The Web container runs Chromium as the unprivileged Node user with all Docker capabilities dropped. The AMD64 seccomp policy lets Chromium create its sandbox user, PID and network namespaces. It retains the kernel check for the `chroot` inside that sandbox. The container uses private shared memory, and Chromium reads the authenticated print page through Web's loopback interface.

`report-chromium-seccomp.json` is derived from [Moby Profiles at a0fa708](https://github.com/moby/profiles/blob/a0fa70805f742f7da15b367770d802ea2a86c68b/seccomp/default.json) under the accompanying Apache-2.0 license. The additions at the beginning of the syscall list are specific to the DIIS Chromium sandbox. Review them when updating the base profile.

The single Web process runs one Chromium render at a time across individual PDF and ZIP requests. A ZIP job can wait for the slot. An individual request retries after a 429 response.

The Web container's named export volume is separate for each environment, owned by UID 1000 and mode 0700. Keep the volume when recreating the Web service so an export can resume while it is valid. The application prunes expired export jobs from the private volume after their 15-minute retention window.
