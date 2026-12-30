# Checks that a Junction installer for Windows updates itself; update_test.py does the work and says how.
#
#   update-test.ps1 build-host --src <repository> --out <folder>
#   update-test.ps1 run --package Junction-2.4.5-windows-x64.exe --host <that folder> --shots <folder for logs>
#
# For a machine that can be thrown away, as an administrator: the installer it runs takes over the Start menu entry and
# the uninstall entry of a Junction that is already there.
$ErrorActionPreference = "Stop"
$python = Get-Command python, python3, py -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $python) { throw "Python 3 is needed" }

# PowerShell makes a list of an unquoted restart,later
$passed = foreach ($a in $args) { if ($a -is [array]) { $a -join "," } else { "$a" } }
& $python.Source "$PSScriptRoot/update_test.py" @passed
exit $LASTEXITCODE
