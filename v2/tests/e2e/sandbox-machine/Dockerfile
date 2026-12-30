# One machine of the stand-in sandbox service: plain Debian with an SSH server that takes short-lived certificates.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server sudo git curl xz-utils ca-certificates procps \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -m -s /bin/bash dev && echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev \
  && mkdir -p /run/sshd /ca && ssh-keygen -q -t ed25519 -N '' -f /ca/user && ssh-keygen -q -t ed25519 -N '' -f /ca/host \
  && printf 'TrustedUserCAKeys /ca/user.pub\nHostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/zli.conf
CMD ["sh", "-c", "ssh-keygen -q -s /ca/host -I host -h -n 127.0.0.1 -V -5m:+1d /etc/ssh/ssh_host_ed25519_key.pub; exec /usr/sbin/sshd -D -e"]
