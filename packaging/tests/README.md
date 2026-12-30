# Does a package update itself?

`update-test.sh` (Linux, macOS) and `update-test.ps1` (Windows) install a Junction package in a folder of its own, start it
as if it were version 2.0.0, and let it find, download, check, install and reopen a release the way it does on a person's
computer. `launch-tests.yml` runs them on every package before a release is made, and a failure stops the release: a
broken updater cannot be repaired from afar.

The release it updates to is the same package, offered by a small server on the same computer (`offer_server.py`). Junction
is told by its test hook (`JX_UPDATE_TEST`, `kicad/update_manager.cpp`) to answer the update bar itself and to write down what
happens.

| case | what must happen |
| --- | --- |
| `restart` | Restart Now: the whole folder is the new version, which opens by itself, knows its version, and leaves nothing behind |
| `later` | installed after quitting; nothing opens by itself |
| `other-program` | another program of the installation is open: nothing changes, and it is not a failure. Then the server has paused updates: still nothing changes. The next quit after that installs, without a second download |
| `cut-off` | the connection drops: the download goes on where it stopped |
| `tampered` | the file is not the signed one: refused, the old version stays, and a good file is fetched next time |
| `foreign-key` | the package's own engine host holds the production key, and refuses a release that is signed with another |
| `production` | the package's own engine host accepts what junctioneda.com signed, and the untouched package updates to the newest release there. Skipped, with a warning on the run's page, when the server cannot be reached or gives out no update (they can be paused, `deploy/README.md`); on Windows only the signature is tested while that release is older than 2.4.5 |

Two things it cannot see. GitHub's Windows machine works as an administrator whom Windows asks nothing, so the question
whether Junction's installer may make changes, and what happens on No, need a real PC. And that the update bar looks right:
for that there is a picture of it in every case, `NN-bar.png`.

## Against a build that is there already

In the Actions tab, run `launch-tests` on the branch that made the build, with the platform, the run id of the build, and
`update` as what to test. Nothing is built but the engine host.

By hand, with Rust and Python 3.9 or newer (on Windows as an administrator, and on a machine that can be thrown away: the
installer takes over the entries of a Junction that is already installed):

```sh
packaging/tests/update-test.sh build-host --src . --out /tmp/host
packaging/tests/update-test.sh run --package Junction-2.4.5-linux-x64.tar.gz --host /tmp/host --shots /tmp/shots
```

`build-host` makes a `junction-engine-host` that trusts, besides the production key in `$JX_ENGINE_PUBLIC_KEY`, a key made at
that moment, and the test puts it in the installed copy. Without that variable `foreign-key` cannot look for the production
key in the package: a warning by hand, a failure on GitHub. `--only restart,later` runs some of the cases. The logs and
pictures of each case are in its folder under `--shots`.

## Without a build

`self_test.py` packs a stand-in for the app (`stand_in/`) with the real engine host and, on Windows, the real installer, and
runs the same cases on it in about a minute, with a key and a server of its own in place of junctioneda.com's. On Linux it
also checks that stand-ins with a mistake each are reported. `ci.yml` runs it on all three systems.
