# Beta deployment on AWS Lightsail

One small server running the app as it is today (SQLite + local files), behind Caddy for HTTPS. About **$14/month**. Expect about an hour the first time.

## 1. Create the server (AWS console)

1. Open **Lightsail**, then **Create instance**.
2. Region: **Mumbai (ap-south-1)**. Platform: **Linux/Unix**. Blueprint: **OS only, Ubuntu 24.04 LTS**.
3. Plan: the **$7 (1 GB RAM, dual-stack)** plan is enough for beta; the setup script adds swap automatically. Pick a **dual-stack** plan, not IPv6-only.
4. Under **SSH key**, download the default key (`.pem`) and keep it safe.
5. Name it `formchat-beta` and click **Create**.
6. **Networking** tab:
   - Create a **static IP** and attach it (free while it's attached).
   - IPv4 firewall: keep **SSH (22)** and **HTTP (80)**, add **HTTPS (443)**. Restrict SSH to your own IP if you can.
7. **Snapshots** tab: turn on **automatic snapshots** (daily).

## 2. Point a domain at it

Ask whoever manages your company DNS to add an **A record**:

```
forms-beta.yourcompany.com  →  <static IP>
```

Wait until `nslookup forms-beta.yourcompany.com` shows the static IP. Caddy needs this to get the HTTPS certificate.

## 3. Connect to the server

From Windows PowerShell (or use the **Connect using SSH** button in the Lightsail console):

```powershell
ssh -i C:\path\to\LightsailKey.pem ubuntu@<static IP>
```

## 4. Get the code and install (on the server)

```bash
git clone https://github.com/24f3003771/Conversational-Form-Platform.git formchat
cd formchat
sudo bash deploy/setup.sh forms-beta.yourcompany.com
```

If the repository is **private**, `git clone` asks for credentials. Use your GitHub username and a [fine-grained personal access token](https://github.com/settings/personal-access-tokens) with read-only *Contents* access to this one repository, not your password. Or upload a copy from Windows instead (this leaves out your local `data/` with its dev keys):

```powershell
cd D:\; tar --exclude=node_modules --exclude=data --exclude=*.log --exclude=.git -czf formchat.tgz formchat
```

```powershell
scp -i C:\path\to\LightsailKey.pem D:\formchat.tgz ubuntu@<static IP>:~
```

Then on the server run `tar xzf formchat.tgz && cd formchat && sudo bash deploy/setup.sh forms-beta.yourcompany.com`.
```

It ends with "Done" and the connector URL. Open `https://forms-beta.yourcompany.com/healthz`; it should show `{"ok":true}`.

## 5. Create real accounts

On first start the server creates a placeholder owner (`owner@example.local`). Make yourself the real owner, then remove the placeholder:

```bash
sudo formchat-admin add-user --email you@yourcompany.com --name "Your Name" --role owner
sudo formchat-admin remove-user --email owner@example.local
```

Add each tester (roles: `editor` builds forms, `viewer` can only read):

```bash
sudo formchat-admin add-user --email tester@yourcompany.com --name "Tester Name"
```

Each command prints a **password** (for the Claude/ChatGPT sign-in page) and a **dashboard API key**, shown only once. Send them to the tester privately, not in a group chat.

Other commands:

```bash
sudo formchat-admin list-users
sudo formchat-admin reset-password --email tester@yourcompany.com
sudo formchat-admin new-key --email tester@yourcompany.com   # replaces a leaked dashboard key
sudo formchat-admin remove-user --email tester@yourcompany.com
sudo formchat-admin backup
```

## 6. Testers connect Claude

1. claude.ai → **Settings → Connectors → Add custom connector**.
2. URL: `https://forms-beta.yourcompany.com/mcp` (leave client ID/secret empty).
3. Sign in on the FormChat page with the emailed password and click **Allow**.
4. Try: *"Make a job application form for a sales role with resume upload."*

Custom connectors need a paid Claude plan. Each tester signs in with their own account, and the audit log records who did what.

Dashboard: `https://forms-beta.yourcompany.com/dashboard`, sign in with the API key.

## Day-to-day

| Task | Command (on the server) |
|---|---|
| See live logs | `journalctl -u formchat -f` |
| Restart | `sudo systemctl restart formchat` |
| Status | `systemctl status formchat` |
| Deploy an update | `cd ~/formchat && git pull && sudo bash deploy/setup.sh forms-beta.yourcompany.com` (data is kept) |
| Backups | Automatic daily (`/var/lib/formchat/backups`, last 14 kept) plus Lightsail snapshots |
| Restore a backup | `sudo systemctl stop formchat`, copy `formchat.db`, `uploads/` and `.secret` from a backup folder into `/var/lib/formchat`, `sudo chown -R formchat:formchat /var/lib/formchat`, `sudo systemctl start formchat` |

## Where things live

| Path | What |
|---|---|
| `/opt/formchat` | App code (replaced on each update) |
| `/var/lib/formchat` | Database, uploads, signing secret, backups. **This is the data; never delete it** |
| `/etc/formchat.env` | Settings (domain, port, data folder) |
| `/etc/caddy/Caddyfile` | HTTPS site config |

## Beta limits (tell testers)

- Trusted testers only: uploads are not virus-scanned yet.
- No real personal or sensitive data until the security and legal review is done.
- No email alerts: check responses in the dashboard or ask Claude.
- One server: if it is down, forms are down until it restarts. systemd restarts the app automatically after a crash.

## Google Sheets sync (optional, one-time setup, ~15 minutes)

Lets each form copy every response into a Google Sheet, live. FormChat signs in to Google as a **service account**: a robot Google account that only touches sheets you explicitly share with it.

### 1. Create the robot account (Google Cloud Console)

1. Go to [console.cloud.google.com](https://console.cloud.google.com), sign in, and create a project (e.g. `formchat`). It's free; no billing is needed for the Sheets API.
2. **APIs & Services → Library**, search **Google Sheets API**, and click **Enable**.
3. **IAM & Admin → Service Accounts → Create service account**. Name it `formchat-sheets`, then click **Done**. It doesn't need any roles.
4. Open the new service account, go to **Keys → Add key → Create new key → JSON**. A `.json` file downloads.
5. Note the service account's email (it looks like `formchat-sheets@your-project.iam.gserviceaccount.com`). This is the address people share their sheets with.

The JSON file is a password. Don't commit it, email it or screenshot it.

### 2. Put the key on the server

In the Lightsail browser terminal:

```bash
sudo nano /etc/formchat-google.json
```

Open the downloaded `.json` file in Notepad, copy everything, paste it into nano, then save with **Ctrl+O**, **Enter**, **Ctrl+X**. Then rerun setup, which locks down the file and switches the feature on:

```bash
cd ~/formchat && git pull && sudo bash deploy/setup.sh 13-235-133-128.sslip.io
```

Look for `==> Enabling Google Sheets sync (formchat-sheets@…)` in the output.

### 3. Link a sheet to a form

- **From Claude:** create a new Google Sheet ([sheets.new](https://sheets.new)), click **Share**, add the robot email as **Editor**, then tell Claude *"Save the responses of my RSVP form to this sheet: <link>"*.
- **From the dashboard:** open the form, then **Settings → Save responses to Google Sheets**, paste the link and click **Connect sheet**.

Existing responses are copied in, and every new response appears as a row within seconds. FormChat keeps its own copy too. If Google is unreachable, rows wait and are retried automatically. Links and errors are visible in the same Settings card.
