# Set up a Google Cloud devbox

A devbox is a personal Linux virtual machine (VM) where your checkouts, tools and agent sessions live. Your laptop connects over Secure Shell (SSH). You can disconnect and return to the same work with tmux, which keeps terminal sessions running on the VM.

This guide adapts the user's setup for teammates. It includes a portable version of the `sshdev` command and a handoff you can give your agent. All project IDs, account addresses and configuration values below are examples to replace with your own.

## Make it your own

Each person should fork Cockpit or create their own version inspired by it. A personal cockpit can follow your own tools, priorities and workflow. Treat this repo as a working example and adapt your copy independently. There is no expectation that everyone maintain one shared version or keep personal versions in sync.

If you fork it, make your fork the `origin` of your checkout and use that checkout as `spec_repo` in Cockpit's setup. Cockpit can commit spec edits, so those edits should belong to your own repository. Point `skills_repo`, `skills_folder` and `skills_branch` to your own skills too. If you build a separate version, reuse the devbox workflow and take the parts of Cockpit that help you.

## Give this to your agent

Clone [Keeper-Dating/cockpit](https://github.com/Keeper-Dating/cockpit), then give your agent this request:

> Read `docs/DEVBOX.md` and set up my personal Google Cloud devbox. Use `scripts/devbox.sh` for the laptop commands. First inspect my existing tools, Google Cloud account, project, billing status and resources. Ask me for missing choices: my devbox project, VM name, zone, approved machine/disk size and budget. Suggest the starter size below unless I choose something else. Confirm that billing is enabled before creating a VM. If billing access is missing, prepare the project ID and the request for Michal or Dawid to link it to the company billing account, then prepare the laptop CLI and shell helpers while waiting. Apply changes only to my designated development project and my own local configuration. Reuse matching resources, preserve existing shell configuration, and explain mismatches before changing resources. Use my own sign-ins and keep credentials in their tools' private configuration. Complete the checks at the end and report what works and any remaining blocker. Set up Cockpit itself only if I ask for it, using my own fork or my own implementation inspired by this repo. Put my app and skills edits in my own repositories.

The agent should run the commands within the user's authorized scope. Cloud provisioning needs an approved project and spending choice. A billing or permission failure is a reason to request that specific access, then resume after it is granted. Keep personal IDs, tokens, private keys and OAuth files in local configuration; commit only generic examples.

## Reference hardware

These are the settings read from the user's VM on 2026-10-09:

| Setting | Reference |
| --- | --- |
| Operating system | Ubuntu 24.04 Long Term Support (LTS), x86-64 |
| Machine type | [`e2-standard-8`](https://cloud.google.com/compute/docs/general-purpose-machines#e2_machine_types): 8 virtual CPUs and 32 GB memory |
| Boot disk | 500 GB SSD Persistent Disk, type `pd-ssd` |
| Zone | `us-east1-b`; choose a supported zone near your work |
| Terminal | Bash on the VM, tmux for persistent terminal sessions |
| SSH access | Google Cloud Identity-Aware Proxy (IAP) tunnel |
| Cockpit service | systemd user service with lingering enabled |

### Starter size

Start at half the reference: `e2-standard-4` (4 virtual CPUs and 16 GB memory) with a 250 GB `pd-ssd` boot disk, at about half the cost. Grow when your work needs it: a stopped VM can change its machine type, and a disk can grow but never shrink. The commands below use the starter size.

The disk is a persistent boot disk. Check current costs in the [Google Cloud pricing calculator](https://cloud.google.com/products/calculator) before provisioning. Stopping the VM ends running sessions and leaves the boot disk allocated and billable.

## 1. Prepare the laptop and project

Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install). The helper supports Bash and Zsh, including the default Zsh on macOS. Sign in with your own work account:

```bash
gcloud auth login
gcloud auth list --filter=status:ACTIVE --format='value(account)'
```

Choose a personal development project. Use an existing project when one has already been assigned. If you need a new project, the agent can create it under the organization or folder your team specifies, with the required project-creation permission:

```bash
# Example values: replace these in your local shell.
export DEVBOX_PROJECT="your-devbox-project"
export DEVBOX_NAME="your-devbox"
export DEVBOX_ZONE="us-east1-b"

gcloud projects describe "$DEVBOX_PROJECT"
# Only when creating a new project; replace the folder ID with the team's value.
# gcloud projects create "$DEVBOX_PROJECT" --folder=YOUR_FOLDER_ID
```

Every cloud command in this guide selects the project explicitly. Use the designated development project throughout.

### Billing comes before the instance

A project must be linked to an active billing account before Compute Engine provisioning. Check it first:

```bash
gcloud billing projects describe "$DEVBOX_PROJECT"
```

Continue when the response contains `billingEnabled: true`. An access error leaves billing status unverified.

**Michal or Dawid may need to link your devbox project to company billing.** Give them your project ID and ask them to confirm that billing is enabled. Project access alone may not include permission to use the billing account. The person linking it needs permissions on both the project and billing account; see [Google's billing setup instructions](https://cloud.google.com/billing/docs/how-to/modify-project).

With the required access and the team's approved billing account ID, the agent or billing administrator can run:

```bash
gcloud billing projects link "$DEVBOX_PROJECT" \
  --billing-account=YOUR_APPROVED_BILLING_ACCOUNT_ID
gcloud billing projects describe "$DEVBOX_PROJECT"
```

Keep the real billing account ID in local configuration. Complete this prerequisite before enabling APIs and creating the VM.

## 2. Configure access and create the VM

The example uses OS Login, which ties Linux access to Google Cloud Identity and Access Management (IAM). An administrator should grant the devbox user these permissions in the personal development project:

| Need | Access |
| --- | --- |
| SSH through IAP | `roles/iap.tunnelResourceAccessor` |
| Log in and install tools with sudo | `roles/compute.osAdminLogin` |
| Inspect and start/stop the VM | `compute.instances.get`, `compute.instances.list`, `compute.projects.get`, `compute.instances.start`, `compute.instances.stop` |

Provisioning also needs permissions to enable services, create instances/disks and configure the chosen network. These are separate from everyday access. An administrator can provision on your behalf. The example attaches no VM service account; use your own `gcloud` sign-in on the VM for work that needs cloud access. See [OS Login setup](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin) and [IAP access requirements](https://cloud.google.com/iap/docs/using-tcp-forwarding).

On the laptop, after billing is enabled:

```bash
gcloud services enable compute.googleapis.com iap.googleapis.com \
  --project="$DEVBOX_PROJECT"
```

Use a team-approved network and subnet, or create a dedicated devbox network as below. Inspect for existing resources first. The subnet's region must match the VM's zone. This example uses `us-east1` for `us-east1-b`:

```bash
export DEVBOX_REGION="us-east1"
export DEVBOX_NETWORK="devbox-network"
export DEVBOX_SUBNET="devbox-subnet"

gcloud compute networks list --project="$DEVBOX_PROJECT"
gcloud compute networks subnets list --project="$DEVBOX_PROJECT"
gcloud compute firewall-rules list --project="$DEVBOX_PROJECT"
gcloud compute instances list --project="$DEVBOX_PROJECT"

# Run these create commands only for resources that are missing.
gcloud compute networks create "$DEVBOX_NETWORK" \
  --subnet-mode=custom --project="$DEVBOX_PROJECT"
gcloud compute networks subnets create "$DEVBOX_SUBNET" \
  --network="$DEVBOX_NETWORK" --region="$DEVBOX_REGION" \
  --range=10.90.0.0/24 --project="$DEVBOX_PROJECT"
gcloud compute firewall-rules create devbox-allow-iap-ssh \
  --network="$DEVBOX_NETWORK" --direction=INGRESS --action=ALLOW \
  --rules=tcp:22 --source-ranges=35.235.240.0/20 \
  --target-tags=devbox-iap --project="$DEVBOX_PROJECT"

gcloud compute instances create "$DEVBOX_NAME" \
  --project="$DEVBOX_PROJECT" --zone="$DEVBOX_ZONE" \
  --machine-type=e2-standard-4 \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-size=250GB --boot-disk-type=pd-ssd \
  --network="$DEVBOX_NETWORK" --subnet="$DEVBOX_SUBNET" \
  --tags=devbox-iap --metadata=enable-oslogin=TRUE \
  --no-service-account --no-scopes
```

The firewall permits SSH from IAP's address range. The creation command assigns an external IP for outbound package downloads. If your organization requires a private VM, use `--no-address` with its approved Cloud NAT or other outbound route. Review existing firewall rules when reusing a network. IAP access is described in [Google's TCP forwarding guide](https://cloud.google.com/iap/docs/using-tcp-forwarding).

Connect once and let `gcloud` create your local SSH key when prompted:

```bash
gcloud compute ssh "$DEVBOX_NAME" --project="$DEVBOX_PROJECT" \
  --zone="$DEVBOX_ZONE" --tunnel-through-iap
```

## 3. Install the laptop's `sshdev` helpers

In the Cockpit checkout on your laptop:

```bash
mkdir -p "$HOME/.config/devbox"
cp scripts/devbox.sh "$HOME/.config/devbox/devbox.sh"
```

Add the following to `~/.zshrc` (Zsh) or `~/.bashrc` (Bash), using your actual values. The agent should merge these lines into the existing file. Reload that file or open a new terminal afterward.

```bash
export DEVBOX_PROJECT="your-devbox-project"
export DEVBOX_ZONE="us-east1-b"
export DEVBOX_NAME="your-devbox"
source "$HOME/.config/devbox/devbox.sh"
```

| Command | What it does |
| --- | --- |
| `sshdev` | Check credentials, start a stopped VM, then connect through IAP |
| `devstatus` | Print the VM state |
| `devstart` / `devstop` | Start / stop your VM |
| `devpush file.txt` | Copy a file into your home directory on the VM |
| `devpush --recurse folder` | Copy a directory into your home directory on the VM |
| `devpull dev/report.txt .` | Copy a remote file to the laptop |
| `devtunnel 8000` | Forward laptop port 8000 to port 8000 on the VM's loopback interface |

The helpers check credentials by requesting an access token with its output discarded. An account marked ACTIVE can still need reauthentication. When refreshing fails, the helper runs `gcloud auth login`. A failed status lookup returns the error; it starts the VM only when its state is `TERMINATED`.

Arguments go to `gcloud compute ssh`. Put SSH flags after `--`:

```bash
sshdev --command='bash -lc "command -v git; command -v tmux"'
sshdev -- -t 'bash -lc "tmux new-session -A -s main"'
```

`devtunnel` uses SSH forwarding inside IAP, so it can reach development servers listening on `127.0.0.1`. Run it in a second terminal and visit `http://localhost:8000`. Only SSH port 22 needs IAP firewall access.

## 4. Prepare the Linux environment

Run these on the VM after `sshdev`:

```bash
sudo apt-get update
sudo apt-get install -y git tmux gh curl ca-certificates python3 python3-venv build-essential
mkdir -p "$HOME/.local/bin" "$HOME/dev/keeper"
```

Add `export PATH="$HOME/.local/bin:$PATH"` to the VM's `~/.bashrc`. Make it available in login shells too, through `~/.profile` or your existing `~/.bash_profile`. Remote commands and services need to find the same tools as your terminal.

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) for Python environments and the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) on the VM using their official instructions. Install the agent tools you use, such as [Claude Code](https://code.claude.com/docs/en/setup). Cockpit requires a Claude Code installation that supports `claude --bg` and `claude agents`; verify those features in the installed version.

Sign in separately on the VM:

```bash
gh auth login
gcloud auth login --no-launch-browser
git config --global user.name "Your Name"
git config --global user.email "your-work-address@example.com"
```

Complete the agent tool's own sign-in as well. These are the VM's credentials. Keep them in the tools' private storage. Clone the repositories your account can access into `~/dev/keeper`. For JavaScript projects, follow each repo's pinned Node version and lockfile.

Start a persistent terminal:

```bash
tmux new-session -A -s main
```

Press `Ctrl-b`, then `d` to detach. Run the same command to return. Optional tmux settings, merged into `~/.tmux.conf`, match the useful parts of the reference setup:

```tmux
set -g mouse on
set -g history-limit 50000
set -g base-index 1
setw -g pane-base-index 1
set -g renumber-windows on
set -sg escape-time 10
```

tmux preserves terminals across SSH disconnections. A VM stop or reboot ends their processes; save work before `devstop`.

## 5. Add Cockpit if you want it

Start from your own fork or build your own implementation, as described above. For a fork, follow [Running your own copy](../README.md#running-your-own-copy) for the Cockpit virtual environment, private setup file, Google OAuth client, permission hooks, skills and HTTPS reverse proxy. Set `checkouts` to your own checkout directory and use your own email and origin. Review the fork's personal wording and skills for your workflow.

Keep the checkout Cockpit deploys from (`spec_repo`) on the deploy branch with nothing uncommitted. Build Cockpit changes in a worktree of their own, such as `<checkout>/.claude/worktrees/<name>`, merge them to the deploy branch, and only then pull them into that checkout. A spec edit refuses to run while the deploy checkout has uncommitted changes (SPEC CODE-8).

Run the Cockpit server as a systemd user service. Enable lingering so user services can run while you are logged out:

```bash
sudo loginctl enable-linger "$(id -un)"
```

The user service's `ExecStart` must name the absolute path to `cockpit-server`. Its `Environment=PATH=...` must include the actual directories of `claude`, `gcloud` and your other tools. See [the deployment details](TECH.md#13-deployment).

For the page's terminal link, set `attach` in your private `setup.toml` to a complete `gcloud` command with your own values:

```toml
attach = "/bin/zsh -lc \"gcloud auth print-access-token </dev/null >/dev/null 2>&1 || gcloud auth login || { echo 'gcloud sign-in failed; press Return to close.'; read -r; exit 1; }; exec gcloud compute ssh your-devbox --project=your-devbox-project --zone=us-east1-b --tunnel-through-iap --command \\\"bash -lc 'cockpit attach {session}'\\\" -- -t\""
```

Like `sshdev`, the command checks the gcloud token first and runs `gcloud auth login` when it needs renewing. The check reads no terminal: gcloud asks for a password only on a terminal, so a token that needs reauthentication fails the check and the sign-in opens the browser instead. The terminal link can use this command without loading the `sshdev` shell function. Verify it from a new laptop terminal. Publish the HTTPS endpoint only after configuring the application's sign-in and your OAuth callback at `<origin>/auth/google/callback`. Use a stable address for a published endpoint. A local development tunnel is also useful for testing other servers on the VM.

## 6. Check the result

The agent should verify these without provisioning extra resources:

1. `gcloud billing projects describe "$DEVBOX_PROJECT"` reports `billingEnabled: true`.
2. Describe the VM and its boot disk to confirm the chosen machine type, image, disk size and disk type.
3. A fresh laptop terminal loads the helpers; `devstatus` and `sshdev` work.
4. A remote login shell finds the tools: `sshdev --command='bash -lc "command -v git tmux gh gcloud uv"'`. Check your agent tool as well.
5. Disconnect and reconnect to tmux; the same terminal session is available.
6. Copy a disposable file with `devpush` and `devpull`, and compare its contents.
7. On the VM, run `python3 -m http.server 8000 --bind 127.0.0.1` from an empty temporary directory. On the laptop, run `devtunnel 8000` and open `http://localhost:8000`. Stop both afterward.
8. If Cockpit was installed, check `systemctl --user status cockpit`, the HTTPS sign-in and the terminal attach link.

Test stop/start only once the user confirms there is no running work to interrupt. A successful check should return through `sshdev`, which starts the stopped VM automatically. If a step fails, report the command and error with credentials redacted, plus the access or configuration needed to finish.

## Request behind this guide

The repository owner's requests to the authoring agent, with personal wording removed:

1. Update the Keeper cockpit repo with generic instructions for a similar devbox and `sshdev` setup. Keep very private information out.
2. Make the guide usable by each teammate's agent. Include the likely billing handoff to Michal or Dawid before instance creation, and the reference instance type and disk size.
3. Suggest that each person fork Cockpit or create their own version inspired by it, with each person maintaining their own version.
