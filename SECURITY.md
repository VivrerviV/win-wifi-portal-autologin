# Security Policy

## Reporting a vulnerability

Please open a private security advisory on GitHub or contact the maintainer through the GitHub profile [VivrerviV](https://github.com/VivrerviV). Do not open a public issue containing credentials, internal network addresses, or exploit details.

## Sensitive data

This project handles local credentials and can optionally configure Windows automatic logon. When reporting an issue or sharing logs/configurations:

- Remove `config.json`, `credentials.dat`, `windows_password.dat`, `state.json`, `monitor_state.json`, `logs/`, and browser profiles.
- Replace real SSIDs, portal URLs, IP addresses, usernames, and machine names with placeholders.
- Never paste passwords or LSA/DPAPI blobs into issues or pull requests.

The repository's `.gitignore` excludes the default locations of these files, but please double-check before committing.