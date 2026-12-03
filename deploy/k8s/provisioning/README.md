# Desk phone provisioning on Kubernetes

Manifests for the provisioning service (`provisioning.mjs`). Desk phones
fetch their settings files from it. What the service does, and every
`PROV_*` setting, is in
[docs/phone-provisioning.md](../../../docs/phone-provisioning.md).

| Path | What |
|---|---|
| `base/` | The Deployment, its Service, its NetworkPolicy, its settings and the Snom CA file. Names no namespace. Not applied directly |
| `do-staging/` | The staging target: namespace, host name, certificate, load balancer, image |
| `do-production/` | The production target. It takes its names from a settings file, and names the image by digest |
| `publish-settings.sh` | Writes the service's own settings Secret |
| `scripts/provisioning-db-grants.mjs`, at the repo root | Gives the service's own database user its rights, and checks them |

## How a phone reaches it

A phone opens a TLS connection and presents its factory certificate. The
service ends TLS itself (`PROV_TLS_CERT_FILE`, `PROV_TLS_KEY_FILE`) and asks
for that certificate in the handshake. So everything between the phone and
the pod must pass TCP through untouched:

- The Service is a load balancer of its own that forwards TCP 443 to the
  pod's port 4010.
- The shared ingress is not used. It ends TLS, and as it is set up it
  cannot ask a client for a certificate and hand it on.
- The balancer must keep the phone's source address. The service counts
  refused requests for each address, and writes the address to the fetch
  log. Behind a balancer that hides it, every phone counts as one address.

The NetworkPolicy leaves only that port reachable. It is open to every
address, because the phones are anywhere.

## What the pod can reach

The same NetworkPolicy sets what the pod can open a connection to:

| To | Port | Why |
|---|---|---|
| The cluster's DNS (`kube-dns` in `kube-system`) | 53, UDP and TCP | To look up the database's name, when `POSTGRES_HOST` is a name |
| Any address outside the private ranges | 5432, TCP | The database |

Nothing else: no other pod or Service, no private address, and no other
port outside the cluster. Answers to a phone's own connection are not held
back.

How the list was found:

- By the code. In the files the service loads, three things open a
  connection of their own accord: the database pool, its listener and the
  start-up lock. All three go to the database. The other files that can
  open one do so only on the API server's paths (a model call, a list of
  voices, a call hook).
- By the settings. The pod's settings name no other service: the ConfigMap
  holds only `PROV_*`, `NODE_ENV` and `LOGLEVEL`, and the settings Secret
  takes only the names in the table below.
- By a run. The service was started with a note made of every connection
  it opened, then sent each kind of fetch, a certificate renewal and a
  restart. It opened connections to its database and looked up that
  database's name.

One more attempt shows in such a run: at each start the logging library
asks for Google's metadata server (169.254.169.254, port 80). The rule does
not admit it. The library gets no answer, gives up, and the service logs as
before.

The rule fits a database at a public address. For a database inside the
cluster or on a private network, the target must replace the second rule
with one that names it. A target can also narrow the second rule to the
database's own address.

### Checking the rule on a cluster

Kubernetes does not show a pod that the rule has cut off from its database.
The pod stays Running and Ready, because `/health` does not use the
database. Every fetch answers 404, and a phone gets no settings. So check
by hand when the rule first reaches a cluster, and after a change to the
rule or to the database's address.

1. **Before the apply**, check two settings: `POSTGRES_PORT` is 5432 or not
   set, and `POSTGRES_HOST` is a public address, or a name that resolves to
   one.
2. **Apply, then wait 30 seconds.** A check made at once can pass on a
   connection opened before the apply. The pool closes an idle connection
   after 10 seconds.
3. **Ask for any settings file from outside:**

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' https://<host>/snom/aaaaaaaaaaaaaaaaaaaaaaaaaa/000413000000.xml
   ```

   The answer is 404 whether or not the database was reached, so read the
   pod's log since the apply. A line `provisioning: request failed` means
   the service could not reach its database. No such line means it could.
   Do this twice, a minute apart.
4. **Roll the pod once**, and see it Ready with no restarts:

   ```bash
   kubectl --context=<cluster> -n <namespace> rollout restart deployment/provisioning
   ```

   Step 3 does not cover a start, and only a start under the rule shows
   that one works. A start looks up the database's name, opens new
   connections, and makes the logging library's attempt. A pod that cannot
   reach its database does not become Ready: the service waits for the
   database before it listens, the start-up probe gives up after two
   minutes, and the container is restarted again and again. A roll also
   takes the newest build of the image's tag (see "The image").

The way back takes the egress rules off and leaves the rest of the policy:

```bash
kubectl --context=<cluster> -n <namespace> patch networkpolicy provisioning --type=merge -p '{"spec":{"policyTypes":["Ingress"],"egress":null}}'
```

It takes effect in seconds. A container that could not start comes up at
its next try. The next apply of the target puts the rules back.

### Checking that the rule blocks

The steps above show that the rule lets the database through. They do not
show that it stops anything else. A cluster accepts the rule whether or not
its network plugin enforces it. A cluster with no nodes shows nothing
either: no pod runs there. Only a pod on a real cluster can show it.

Run this from the pod when the rule first reaches a cluster. It tries each
address once and waits five seconds:

```bash
kubectl --context=<cluster> -n <namespace> exec deploy/provisioning -- node -e '
const net = require("node:net");
for (const target of process.argv.slice(1)) {
  const [host, port] = target.split(":");
  const socket = net.connect({ host, port: Number(port), timeout: 5000 });
  const say = (what) => { console.log(target, what); socket.destroy(); };
  socket.once("connect", () => say("connected"));
  socket.once("timeout", () => say("no answer"));
  socket.once("error", (err) => say(err.code));
}' <database address>:5432 kubernetes.default.svc:443 <another Service of the cluster>:<its port> example.com:443 169.254.169.254:80
```

| Target | What it stands for | With the rule |
|---|---|---|
| The database, port 5432 | The one thing the pod needs | `connected` |
| `kubernetes.default.svc:443` | The cluster's own API | `no answer` |
| Another Service of the cluster | Every other workload | `no answer` |
| `example.com:443` | Any other port outside the cluster | `no answer` |
| `169.254.169.254:80` | The cloud's metadata server | `no answer` |

A line that says `connected` or `ECONNREFUSED` for one of the last four
means packets reached that address: the rule is not enforced. The
`kubernetes.default.svc` line also shows that names still resolve.
`ENOTFOUND` or `EAI_AGAIN` there means the DNS rule does not fit the
cluster's DNS pods.

The test proves something only if it can fail. So run it once more with the
egress rules taken off (the way back above): the last four should then say
`connected`, or `ECONNREFUSED` where nothing listens. Then apply the target
again and see them go back to `no answer`.

The rule lets the pod reach port 5432 at any public address, not only the
database's. A target can narrow it to the database's own address.

## What the pod needs

| Thing | Where it comes from |
|---|---|
| The namespace | It must exist. It is not in the kustomization, so `kubectl delete -k` leaves it |
| Secret `provisioning-secretenv` | `./deploy/k8s/provisioning/publish-settings.sh --env=<env>` (below) |
| Secret `provisioning-tls` | The target's cert-manager `Certificate` |
| The image pull Secret `aplisay-ar-pull` | Made by hand in the namespace. The registry is private |
| The database upgrade | `tools/agent-admin.js upgrade-db`. Without it the process exits at start |
| In production, a database user of its own | `scripts/provisioning-db-grants.mjs` ("The database user" below) |

The pod does not start until each Secret exists.

## The settings Secret

The service has a settings bundle of its own. It holds only the variables
the service reads.

```bash
./deploy/k8s/provisioning/publish-settings.sh --env=staging
```

- It reads `.env.<env>` at the root of the checkout it is run from, the same
  file the API server's bundle is made from. So the two cannot drift apart,
  and there is no second file of secrets. `--file=<path>` names another
  file.
- It writes the Secret `provisioning-secretenv` in the target's namespace,
  on the cluster bound to that environment. It asks before it writes.
  `--dry-run` writes nothing.
- It prints the names it bundled and the names it did not find. It never
  prints a value.
- The pod reads the Secret at start. Roll it after a publish.
- `--db-user-file=<path>` names a file with two lines, `POSTGRES_USER` and
  `POSTGRES_PASSWORD`. They go into the bundle in place of the API
  server's. The script refuses a file that holds anything else, or that
  names the API server's user. Production must give it.

What it takes from the file, and nothing else:

| Variable | Why |
|---|---|
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | The database |
| `POSTGRES_CA`, `POSTGRES_CERT`, `POSTGRES_KEY`, `POSTGRES_RO_SERVER_NAME` | Its TLS, where it wants a client certificate: the server's CA, the client certificate and key, and the name on the server's certificate |
| `CREDENTIALS_KEY` | The phone's admin password is made from it. It must be the API server's |
| `PBX_REGISTRAR_DOMAIN`, `REGSERVER_REGISTRAR` | When a phone names a model other than the one typed, its lines are worked out again at the fetch, and a new line takes this name. Without it that fetch fails |
| `PBX_RELEASE` | Which phone system features are on, as on the API server |

The list is the `ONLY` line in `publish-settings.sh`. Each setting is there
by its exact name, the database's too. A setting the service comes to read
later must be added there.

Not in the list:

- `NODE_ENV` and `DB_FORCE_SYNC`: the manifests set the first, and the pod
  runs with the second unset.
- The `POSTGRES_POOL_*` settings. They are the API server's own, and the
  pod runs with the defaults: five connections at most.

The process decrypts the bundle at start, and a value in the bundle
replaces a value of the same name from the ConfigMap. The list holds no
`PROV_*` name, so the manifests' own settings stand.

`PROV_PUBLIC_URL` is set in the target. The API server needs the same value
in its own settings: it puts it in each phone's settings address.

The filter is `--only` of `deploy/bundle-secretenv.sh`. Another service can
use it the same way, with the Kubernetes target and a Secret name of its
own (`--k8s-secret`). `--only` does not write to the default Secret names,
which hold the bundle of the whole file.

## The image

The API server's image runs the service as it is: the manifests only change
the command to `node provisioning.mjs`. Run the build the environment's API
server runs. At start the service does the same start-up database work as
the API server, so a newer build would do a newer build's work first. In
production it does none of that work ("Starting as this user"), and a newer
build would exit if its schema step is not in place.

On staging that is `llm-agent-staging:staging`, which the staging build
pushes. The pull policy is `Always`, so the pod takes the newest build each
time its container starts: at a roll, and at any restart. After a staging
build, roll it, so it does not wait for its next restart:

```bash
kubectl --context=<cluster> -n b2bua rollout restart deployment/provisioning
```

Production names the image by digest, so the pod runs one build until the
target is changed. "Moving the image at a release" below has the steps.

## The certificate

cert-manager renews the certificate 30 days before it ends, and writes the
new one to the Secret the pod mounts.

- The service reads its certificate files again once a minute and loads a
  renewed certificate by itself. Nothing restarts.
- The liveness probe checks that the certificate the service presents is
  the one on disk. It restarts the container only after three failed
  checks running. With such a build one check can fail after a renewal.
  Two can fail when the files change between the service's reads of the
  certificate and of the key: it then loads the pair a minute later.
- A build from before the service could do this never loads the new
  certificate. There the probe fails three times and the kubelet restarts
  the container, which loads it. So the manifests are safe with either
  build.
- A Secret that holds a certificate and a key that do not fit each other
  stops the pod. The running process keeps the certificate it has. But the
  probe fails while the certificate on disk is not the one presented, so
  after three checks the container is restarted, and the service does not
  start with such a pair. Nothing answers until the Secret is put right.
  A renewal does not cause this: cert-manager writes the two together, and
  the kubelet swaps the mounted files in one step.

Do not replace the liveness probe with a plain HTTP probe while a build
without the reload can still run: that build would serve its old
certificate until it expires.

## The Snom CA file

`base/snom-ca.pem` holds two public certificates, as Snom publishes them:

| Certificate | Source | SHA-256 fingerprint |
|---|---|---|
| Root, `snom technology AG SHA-256 CA` | `https://downloads.snom.com/documentation/ca-256.crt` | `74:6D:74:35:7F:0A:00:EC:C6:15:D5:95:14:FF:BA:DF:7C:AA:06:ED:8A:66:F3:3A:AE:A6:A1:A1:51:A2:1D:40` |
| Intermediate, `Snom Phone 1 SHA-256` | `https://downloads.snom.com/documentation/phone1-256.crt` | `AC:6B:0E:FA:80:C1:F9:2D:AE:01:AD:D8:4C:C8:CE:06:9E:45:DD:34:F7:A0:A2:54:B4:B2:DC:BB:D0:F4:DE:88` |

It reaches the pod as a generated ConfigMap. The root's fingerprint is the
one pinned in `lib/provisioning/server.js`: the service refuses to start on
a file whose root does not match. To check the file:

```bash
openssl x509 -in deploy/k8s/provisioning/base/snom-ca.pem -noout -fingerprint -sha256
```

That prints the first certificate, the root. Snom's page for these files
("TLS Support" on service.snom.com) lists the download addresses and prints
no fingerprints.

Snom's older root (`ca.crt`, SHA-1, a 1024-bit key) is left out on purpose.
A phone whose factory certificate is under it is refused. Snom lists the
models: among them the 710 and D710, D712, D715, D725, D745 and D765, unless
the unit was given a SHA-256 certificate later.

## Staging

The staging name is `prov.sip-staging.aplisay.net`. It is inside the DNS
zone `sip-staging.aplisay.net`, which the cluster's `letsencrypt-dns` issuer
already serves. So the certificate needs no DNS or issuer work.

### A namespace that another repo owns

The target deploys into the namespace `b2bua`, beside the SIP edge and call
control. That namespace and everything else in it belong to the manifests
of the aplisay-b2bua repo. These manifests live here and only add to it:

- Every object here is named `provisioning`, or starts with it. No manifest
  of aplisay-b2bua uses such a name.
- The NetworkPolicy and the Service select the label
  `app.kubernetes.io/name: provisioning`, which only this pod has. A pod
  that no policy selects is not touched by it, so the other workloads stay
  as they are.
- The namespace already holds the pull Secret.
- **Take care with `kubectl delete -k` on an aplisay-b2bua target.** Some of
  them hold the Namespace itself. Deleting one of those removes the
  namespace, and with it this service, its Secrets and its load balancer.

### Before the first apply

1. **The settings Secret:**
   `./deploy/k8s/provisioning/publish-settings.sh --env=staging`.
2. **The database** is at the schema the image expects (the API server of
   the same build already runs on it).

### Apply

```bash
kubectl --context=<cluster> diff -k deploy/k8s/provisioning/do-staging
```

```bash
kubectl --context=<cluster> apply -k deploy/k8s/provisioning/do-staging
```

The apply makes a DigitalOcean load balancer named `prov-staging`, which is
charged for. Then:

1. Read the balancer's address:
   `kubectl -n b2bua get svc provisioning` (EXTERNAL-IP).
2. In the zone `sip-staging.aplisay.net`, add an A record `prov` with that
   address, TTL 300.
3. Wait for the certificate:
   `kubectl -n b2bua get certificate provisioning-tls` shows Ready. It does
   not wait for the A record.
4. Check from outside: `curl https://prov.sip-staging.aplisay.net/health`
   prints `ok`. A request for any settings file with no certificate gets a
   404 with an empty body.
5. Give the API server
   `PROV_PUBLIC_URL=https://prov.sip-staging.aplisay.net`. Until it has
   that, `POST /phones/{phoneId}/provision` answers 503 and no phone is
   given an address.

The address stays the same for as long as the Service exists. Deleting the
Service deletes the balancer, and a new one gets a new address: change the
A record then. To stop the service and keep the balancer:

```bash
kubectl --context=<cluster> -n b2bua scale deployment/provisioning --replicas=0
```

## The database user

On staging the service holds the API server's database user. In production
it has a user of its own, which holds these rights and no others:

| Table | Rights | Why |
|---|---|---|
| `devices` | Read. Update of the fetch record: the model, firmware and certificate the phone reported, the state, a refusal, the version counters and the fetch times | Finds the phone a settings address names. Records each fetch |
| `device_fetch_logs` | Read, insert, delete | Writes one row for a request. Deletes rows past their keep time |
| `phones` | Read. Update of `updated_at` only | Reads the phone of a device. Postgres wants an update right before it lets a user lock a row. No phone is changed |
| `lines` | Read, insert, delete. Update of `position` and `covers` | When a phone reports another model than the one typed, its lines are worked out again |
| `phone_registrations` | Read, insert, delete | The SIP account of each line. A new line gets one, and a removed line loses its own |
| `phone_changes` | Read, insert | Records why the lines of a phone changed |
| `organisations`, `directory_entries`, `extensions`, `extension_members`, `phone_people`, `phone_rules`, `phone_numbers`, `instances` | Read | To work out which lines a phone carries, and their labels |
| The sequence `line_number_seq` | Use | A new line takes its number from it |

The list, with every column, is `RIGHTS` in
`scripts/provisioning-db-grants.mjs`. `--list` prints it. A test
(`tests/provisioning-db-grants.test.mjs`) runs the fetch handler as a user
that holds only the list.

So this user cannot read an agent, a user, an API key or a call. It cannot
change a phone's settings address, its owner or its label. It cannot make,
change or drop a table.

Reads are on whole tables, not on chosen columns: the service reads whole
rows. So the user can read every column of the tables above, for every
organisation.

### Making the user

1. **Make the user**, as the database's admin. Make a long random password
   and keep it out of the repo:

   ```sql
   CREATE ROLE <user> LOGIN PASSWORD '<password>';
   ```

   A user made in a cloud console may come with more rights than this.
   Step 3 finds that.
2. **Give it the list.** Run this with the settings file of the user that
   owns the tables, which is the API server's:

   ```bash
   node scripts/provisioning-db-grants.mjs -p .env.production --role=<user> --apply
   ```

   It takes every table and sequence right in the schema away from the
   user, then grants the list, in one transaction. Without `--apply` it
   prints the statements and changes nothing.
3. **Check it:**

   ```bash
   node scripts/provisioning-db-grants.mjs -p .env.production --role=<user> --check
   ```

   It prints each difference between what the user holds and the list, and
   exits 1 when there is one. It counts what the user has through `PUBLIC`
   or another role, an attribute such as `SUPERUSER`, and the right to make
   tables.
4. **Publish the settings** with the user's file (see "The settings
   Secret"), and roll the pod.

Do steps 2 and 3 again after a release that changes the list, before the
pod runs that release. Do step 3 after each database upgrade: it also names
a table or column of the list that the database does not have yet.

### Starting as this user

A process with this user must run with `DB_SKIP_SCHEMA_WORK=true`. The
production target sets it.

Without it the service does the same database work at start as the API
server: it makes and alters tables, and rewrites rows of tables it does not
otherwise use. This user may do none of that, so the process exits.

With it the service changes nothing at start. It only reads which schema
steps are in place, and exits if the phone provisioning step is not. So
the schema work must be done before the pod starts, by the API server of
the same release or by `tools/agent-admin.js upgrade-db`.

`DB_FORCE_SYNC=true` wins over the setting, so `upgrade-db` does its work
whatever the settings file says.

`tests/provisioning-db-grants.test.mjs` also starts a second process that
signs in as the user: with the setting it starts, and without it the start
is refused.

## Production

`do-production/` is the production target. It deploys the same objects as
staging, with these differences:

- **Its names are not in the repo's manifests.** They come from
  `do-production/settings.env`: the namespace, the host name, the
  certificate issuer and the image. Copy `settings.env.example` to it and
  fill in every line. It holds no secret.
- **The image is named by digest.** A tag is refused.
- **The settings Secret holds the service's own database user.**
  `publish-settings.sh --env=production` refuses to run without
  `--db-user-file`.
- **The service does no schema work at start**
  (`DB_SKIP_SCHEMA_WORK=true`), because that user may not.
- **No cluster is bound to it.** Every command names the cluster.

Render it with `render.sh`, not with `kubectl apply -k`:

```bash
./deploy/k8s/provisioning/do-production/render.sh | kubectl --context=<cluster> diff -f -
```

```bash
./deploy/k8s/provisioning/do-production/render.sh | kubectl --context=<cluster> apply -f -
```

`kubectl` stops by itself when `settings.env` or one of its lines is
missing. It does not stop on an empty value, and an empty namespace would
put the service in the cluster's default one. `render.sh` checks each value
first and prints nothing when one is wrong.

The target puts a DigitalOcean network load balancer in front, named
`prov-production`, as staging does. On another cloud the Service patch in
`do-production/kustomization.yaml` must change: the balancer has to pass
TCP through and keep the phone's source address.

### Before the first apply

1. **The names.** Fill in `do-production/settings.env`.
2. **The namespace** exists, and holds the pull Secret `aplisay-ar-pull`.
3. **The issuer** can prove the host name by DNS. The service has no plain
   HTTP port, so an HTTP proof cannot work.
4. **The database** is at the schema the image expects, and at a public
   address on port 5432 (see "What the pod can reach"). If it is not, give
   the target a rule that names it.
5. **The database user** exists and passes the check ("The database user").
6. **The settings Secret:**

   ```bash
   ./deploy/k8s/provisioning/publish-settings.sh --env=production --db-user-file=<path> --k8s-context=<cluster>
   ```

After the apply, the steps are staging's: read the balancer's address, add
the DNS record for the host name, wait for the certificate, check `/health`
from outside, and give the API server the same `PROV_PUBLIC_URL`. Then do
"Checking the rule on a cluster" and "Checking that the rule blocks".

### Moving the image at a release

The pod runs the build named by `IMAGE_DIGEST` in `settings.env`, and
nothing else moves it. At each release:

1. Wait until production's API server runs the release and its database
   upgrade is done.
2. Read the digest of the release's API server image:

   ```bash
   gcloud artifacts docker images describe europe-west1-docker.pkg.dev/llm-voice/containers/llm-agent/llm-agent:<release tag> --format='value(image_summary.digest)'
   ```

3. If the release changes the list of database rights, apply and check
   them ("Making the user", steps 2 and 3).
4. Put the digest in `settings.env` as `IMAGE_DIGEST`, and commit it. The
   commit is the record of which build ran when.
5. Diff, then apply, with `render.sh` as above. The apply changes the pod
   template, so it rolls the pod. No restart is needed.

To go back, put the earlier digest in and apply again.

## Behind a proxy instead

Not built here, and not tested by us against a real proxy. If a proxy must
end TLS, it has to ask the phone for a certificate without checking it and
pass it on in a header:
[docs/phone-provisioning.md](../../../docs/phone-provisioning.md#behind-a-proxy)
has the rules. The manifests would change like this:

- Settings: `PROV_CLIENT_CERT_HEADER` and `PROV_TRUSTED_PROXIES` in place
  of `PROV_TLS_CERT_FILE` and `PROV_TLS_KEY_FILE`. No certificate volume, no
  copy at start, plain HTTP probes.
- The Service stays a ClusterIP.
- The NetworkPolicy must let only the proxy's pods reach the port:

  ```yaml
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: <the proxy's namespace>
          podSelector:
            matchLabels:
              <the proxy's pod labels>
      ports:
        - protocol: TCP
          port: https
  ```

A proxy's pod addresses change, so `PROV_TRUSTED_PROXIES` would have to be a
range that other pods share. Then only the NetworkPolicy limits which pods
reach the port. Check that the cluster's network plugin enforces it, for
pods on the host network too.
