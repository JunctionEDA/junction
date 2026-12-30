# Tests installer.nsi on Windows, with small stand-ins for the programs of Junction.
#
#   pwsh packaging/windows/test-installer.ps1 [-MakeNsis C:\...\makensis.exe] [-Work <scratch folder>] [-Keep]
#
# Needs an elevated shell. It really installs: to C:\Program Files\Junction and to the scratch folder, with the registry
# keys and shortcuts of Junction. So it refuses to run where Junction is installed, and it removes all of it at the end.
# Takes about three minutes. Exit code 0: everything is fine; 1: something is not, see the lines with FAIL.

param(
    [string] $MakeNsis = '',
    [string] $Work = '',
    [switch] $Keep
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if( -not $Work )
{
    $temp = if( $env:RUNNER_TEMP ) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
    $Work = Join-Path $temp 'junction-installer-test'
}

$script:failed = 0
$script:started = @()

$home1 = Join-Path $env:ProgramFiles 'Junction'
$keys = 'SOFTWARE\KiCad Collaborative', 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\KiCadCollaborative',
        'SOFTWARE\Classes\kicad-collab'
$menu = Join-Path ( [Environment]::GetFolderPath( 'Programs' ) ) 'Junction'
$oldMenu = Join-Path ( [Environment]::GetFolderPath( 'Programs' ) ) 'KiCad Collaborative'

# How long the test installers wait, in seconds.
$waits = @{ WAIT_UPDATE = 8; WAIT_SILENT = 4; WAIT_BY_HAND = 2; WAIT_SCANNER = 3; WAIT_TRIAL = 60 }


function Title( [string] $text )
{
    Write-Host ''
    Write-Host "== $text"
}


function Check( [string] $what, [bool] $good )
{
    if( $good )
    {
        Write-Host "  ok    $what"
    }
    else
    {
        Write-Host "  FAIL  $what"
        $script:failed++
    }
}


# The keys are where the installer's own word size puts them: MSYS2's NSIS, which builds the release, makes a 64-bit
# installer, and the one from nsis.sourceforge.io a 32-bit one.
function Get-Value( [string] $key, [string] $name )
{
    foreach( $view in 'Registry64', 'Registry32' )
    {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey( 'LocalMachine', $view )
        $sub = $base.OpenSubKey( $key )

        if( $sub )
        {
            $value = $sub.GetValue( $name )
            $sub.Close()
            return $value
        }
    }

    return $null
}


function Test-AnyKey
{
    foreach( $key in $keys )
    {
        foreach( $view in 'Registry64', 'Registry32' )
        {
            $sub = [Microsoft.Win32.RegistryKey]::OpenBaseKey( 'LocalMachine', $view ).OpenSubKey( $key )

            if( $sub )
            {
                $sub.Close()
                return $true
            }
        }
    }

    return $false
}


function Start-Program( [string] $exe, [string] $arguments )
{
    # ProcessStartInfo passes the arguments on as they are; /D= has to stay without quotes.
    $info = New-Object Diagnostics.ProcessStartInfo $exe, $arguments
    $info.UseShellExecute = $false
    $info.WorkingDirectory = $Work
    $info.EnvironmentVariables['TEMP'] = "$Work\temp"      # an installer that is killed leaves files there
    $info.EnvironmentVariables['TMP'] = "$Work\temp"
    $process = [Diagnostics.Process]::Start( $info )
    $script:started += $process
    return $process
}


function Stop-Program( $process )
{
    if( -not $process.HasExited )
    {
        try { $process.Kill() } catch { }
        $process.WaitForExit( 10000 ) | Out-Null
    }
}


# Runs a test installer to its end and checks the exit code.
function Run( [int] $want, [string] $name, [string] $arguments )
{
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $process = Start-Program ( Join-Path $Work "$name.exe" ) $arguments

    if( -not $process.WaitForExit( 90000 ) )
    {
        Stop-Program $process
        Check "$name.exe $arguments ends" $false
        return
    }

    $seconds = [Math]::Round( $clock.Elapsed.TotalSeconds, 1 )
    $code = $process.ExitCode
    Check "$name.exe $arguments : exit code $code, expected $want ($seconds s)" ( $code -eq $want )
}


# Everything in a folder, with contents. Leaves out .update-new, which may stay behind when something keeps it open.
function Get-Snapshot( [string] $folder )
{
    if( -not ( Test-Path -LiteralPath $folder ) )
    {
        return '(no folder)'
    }

    $lines = foreach( $item in Get-ChildItem -LiteralPath $folder -Recurse -Force | Sort-Object FullName )
    {
        $name = $item.FullName.Substring( $folder.Length )

        if( $name -like '\.update-new*' )
        {
            continue
        }

        if( $item.PSIsContainer ) { $name } else { "$name $( ( Get-FileHash -LiteralPath $item.FullName ).Hash )" }
    }

    return ( $lines -join "`n" )
}


function Check-Version( [string] $folder, [string] $version )
{
    $found = foreach( $file in 'bin\version.txt', 'share\kicad\version.txt' )
    {
        $path = Join-Path $folder $file
        if( Test-Path -LiteralPath $path ) { ( Get-Content -LiteralPath $path -Raw ).Trim() } else { 'none' }
    }

    $found = $found -join ' and '
    Check "bin and share are of version $version (found $found)" ( $found -eq "$version and $version" )
}


function Check-Clean( [string] $folder )
{
    $left = @( Get-ChildItem -LiteralPath $folder -Force -Filter '.update-*' -ErrorAction SilentlyContinue )
    Check "no .update-* folder is left" ( $left.Count -eq 0 )
}


function Remove-Tree( [string] $folder )
{
    # A program that was just stopped can hold its files for a moment longer.
    foreach( $try in 1..20 )
    {
        if( -not ( Test-Path -LiteralPath $folder ) )
        {
            return
        }

        try { Remove-Item -LiteralPath $folder -Recurse -Force } catch { Start-Sleep -Milliseconds 500 }
    }
}


# The running programs of a folder.
function Get-Running( [string] $folder )
{
    Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith( "$folder\", 'OrdinalIgnoreCase' ) }
}


# As if Junction had never been installed.
function Reset-Computer
{
    # The second line is for what the stand-ins started themselves.
    foreach( $process in $script:started ) { Stop-Program $process }
    foreach( $process in @( Get-Running $home1 ) + @( Get-Running $Work ) ) { Stop-Program $process }

    $script:started = @()
    Remove-Tree $home1
    Remove-Tree ( Join-Path $Work 'Other Place' )
    Remove-Tree $menu
    Remove-Tree $oldMenu

    foreach( $key in $keys )
    {
        foreach( $view in 'Registry64', 'Registry32' )
        {
            [Microsoft.Win32.RegistryKey]::OpenBaseKey( 'LocalMachine', $view ).DeleteSubKeyTree( $key, $false )
        }
    }
}


# Waits up to so many seconds for something to become true.
function Wait-Until( [int] $seconds, [scriptblock] $condition )
{
    foreach( $try in 1..( $seconds * 5 ) )
    {
        if( & $condition )
        {
            return $true
        }

        Start-Sleep -Milliseconds 200
    }

    return $false
}


function Find-MakeNsis
{
    if( $MakeNsis )
    {
        return $MakeNsis
    }

    $found = {
        foreach( $path in 'C:\msys64\ucrt64\bin\makensis.exe', "${env:ProgramFiles(x86)}\NSIS\makensis.exe" )
        {
            if( Test-Path $path ) { return $path }
        }

        $command = Get-Command makensis -ErrorAction SilentlyContinue
        if( $command ) { return $command.Source }
    }

    $path = & $found

    # MSYS2's when it can be had, because the release is built with that one.
    if( -not $path -and ( Test-Path 'C:\msys64\usr\bin\bash.exe' ) )
    {
        & 'C:\msys64\usr\bin\bash.exe' -lc 'pacman -Sy --noconfirm --needed mingw-w64-ucrt-x86_64-nsis' | Out-Host
        $path = & $found
    }

    if( -not $path )
    {
        choco install nsis -y --no-progress | Out-Host
        $path = & $found
    }

    if( -not $path )
    {
        throw 'makensis was not found and could not be installed'
    }

    return $path
}


# One program for all of them; trial.txt beside it says what "kicad-cli version" does.
$source = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

static class StandIn
{
    static int Main( string[] args )
    {
        string self = Assembly.GetExecutingAssembly().Location;
        string folder = Path.GetDirectoryName( self );

        if( args.Length == 1 && args[0] == "version" )
        {
            string[] trial = File.ReadAllText( Path.Combine( folder, "trial.txt" ) ).Trim().Split( ' ' );
            Console.WriteLine( File.ReadAllText( Path.Combine( folder, "version.txt" ) ).Trim() );

            if( trial[0] == "sleep" )
                Thread.Sleep( int.Parse( trial[1] ) );

            if( trial[0] == "exit" )
                return int.Parse( trial[1] );

            if( trial[0] == "hold" )
            {
                // Leaves a program behind that keeps a file of the new "share" open.
                string file = Path.GetFullPath( Path.Combine( folder, @"..\share\kicad\version.txt" ) );
                ProcessStartInfo info = new ProcessStartInfo( self, "hold " + trial[1] + " \"" + file + "\"" );
                info.UseShellExecute = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                info.WorkingDirectory = Path.GetTempPath();
                Process.Start( info );
                Thread.Sleep( 1000 );
            }

            return 0;
        }

        if( args.Length == 3 && args[0] == "hold" )
        {
            using( new FileStream( args[2], FileMode.Open, FileAccess.Read, FileShare.ReadWrite ) )
                Thread.Sleep( int.Parse( args[1] ) );

            return 0;
        }

        if( args.Length == 1 )
            Thread.Sleep( int.Parse( args[0] ) );

        return 0;
    }
}
'@


# What would be in the stage folder of a build.
function New-Stage( [string] $name, [string] $version, [string] $trial, [hashtable] $more = @{} )
{
    $stage = Join-Path $Work "stage-$name"
    New-Item -ItemType Directory -Force "$stage\bin\plugins\3d", "$stage\share\kicad\schemas" | Out-Null

    foreach( $program in 'junction', 'pcbnew', 'kicad-cli' )
    {
        Copy-Item "$Work\standin.exe" "$stage\bin\$program.exe"
    }

    $files = @{
        'bin\version.txt' = $version
        'bin\trial.txt' = $trial
        'bin\plugins\3d\plugin.dll' = "plugin $version"
        'share\kicad\version.txt' = $version
        'share\kicad\schemas\schema.json' = "{ `"version`": `"$version`" }"
    } + $more

    foreach( $file in $files.Keys )
    {
        New-Item -ItemType Directory -Force ( Split-Path "$stage\$file" ) | Out-Null
        Set-Content -LiteralPath "$stage\$file" -Value $files[$file]
    }
}


function New-Installer( [string] $makensis, [string] $name, [string] $version )
{
    $script = Join-Path $PSScriptRoot 'installer.nsi'
    $defines = foreach( $wait in $waits.Keys ) { "-D$wait=$( $waits[$wait] )" }

    if( Test-Path "$Work\stage-$name\etc" )
    {
        $defines += '-DCONTENTS=bin share etc'
    }

    # -X after the script, so that it wins over the script's own OutFile
    & $makensis -V2 "-DVERSION=$version" "-DSTAGEDIR=$Work\stage-$name" $defines $script "-XOutFile '$Work\$name.exe'" |
        Out-Host

    if( $LASTEXITCODE -ne 0 )
    {
        throw "makensis failed for $name"
    }
}


# --------------------------------------------------------------------------------------------------------------------

$user = New-Object Security.Principal.WindowsPrincipal( [Security.Principal.WindowsIdentity]::GetCurrent() )

if( -not $user.IsInRole( [Security.Principal.WindowsBuiltInRole]::Administrator ) )
{
    Write-Host 'This has to run in an elevated shell.'
    exit 1
}

if( ( Test-Path $home1 ) -or ( Test-AnyKey ) )
{
    Write-Host 'Junction is installed here. This test would remove it, so it does not run.'
    exit 1
}

try
{
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Remove-Tree $Work
    New-Item -ItemType Directory -Force "$Work\temp" | Out-Null

    $nsis = Find-MakeNsis
    Write-Host "NSIS: $nsis $( & $nsis -VERSION )"

    Set-Content "$Work\standin.cs" $source
    $csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"      # part of Windows
    & $csc -nologo -platform:x64 "-out:$Work\standin.exe" "$Work\standin.cs" | Out-Host

    if( $LASTEXITCODE -ne 0 )
    {
        throw 'csc failed'
    }

    New-Stage 'old' '1.0.0' 'exit 0' @{ 'bin\only-old.txt' = 'x'; 'share\old\x.txt' = 'x' }
    New-Stage 'new' '2.0.0' 'exit 0' @{ 'bin\only-new.txt' = 'x'; 'etc\new.txt' = 'x' }
    New-Stage 'broken' '3.0.0' 'exit 7'
    New-Stage 'stuck' '4.0.0' 'hold 600000' @{ 'etc\new.txt' = 'x' }
    New-Stage 'slow' '5.0.0' 'sleep 50000'

    New-Installer $nsis 'old' '1.0.0'
    New-Installer $nsis 'new' '2.0.0'
    New-Installer $nsis 'broken' '3.0.0'
    New-Installer $nsis 'stuck' '4.0.0'
    New-Installer $nsis 'slow' '5.0.0'

    $uninstallKey = $keys[1]
    $quoted = '"' + $home1 + '\bin\junction.exe" "%1"'


    Title 'First install, /S'
    Run 0 'old' '/S'
    Check-Version $home1 '1.0.0'
    Check-Clean $home1
    Check 'uninstall.exe is there' ( Test-Path "$home1\uninstall.exe" )
    Check 'InstallDir' ( ( Get-Value $keys[0] 'InstallDir' ) -eq $home1 )
    Check 'kicad-collab is a URL scheme' ( ( Get-Value $keys[2] 'URL Protocol' ) -eq '' )
    Check 'kicad-collab links open Junction' ( ( Get-Value "$( $keys[2] )\shell\open\command" '' ) -eq $quoted )
    Check 'kicad-collab icon' ( ( Get-Value "$( $keys[2] )\DefaultIcon" '' ) -eq "$home1\bin\junction.exe,0" )
    Check 'DisplayName' ( ( Get-Value $uninstallKey 'DisplayName' ) -eq 'Junction 1.0.0' )
    Check 'DisplayVersion' ( ( Get-Value $uninstallKey 'DisplayVersion' ) -eq '1.0.0' )
    Check 'UninstallString' ( ( Get-Value $uninstallKey 'UninstallString' ) -eq "`"$home1\uninstall.exe`"" )
    Check 'NoModify' ( ( Get-Value $uninstallKey 'NoModify' ) -eq 1 )
    Check 'NoRepair' ( ( Get-Value $uninstallKey 'NoRepair' ) -eq 1 )
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut( "$menu\Junction.lnk" )
    Check "shortcut to $( $link.TargetPath ) in $( $link.WorkingDirectory )" `
            ( $link.TargetPath -eq "$home1\bin\junction.exe" -and $link.WorkingDirectory -eq $home1 )
    $link = $shell.CreateShortcut( "$menu\Uninstall.lnk" )
    Check "shortcut to $( $link.TargetPath )" ( $link.TargetPath -eq "$home1\uninstall.exe" )


    Title 'Upgrade, /S, over what the installers up to 2.4.4 left'
    Set-Content "$home1\bin\kicad.exe" 'the project manager of an old build'
    Set-Content "$home1\notes.txt" 'the person''s own'
    New-Item -ItemType Directory $oldMenu | Out-Null
    Run 0 'new' '/S'
    Check-Version $home1 '2.0.0'
    Check-Clean $home1
    Check 'files that the new version does not have are gone' `
            ( -not ( Test-Path "$home1\bin\only-old.txt" ) -and -not ( Test-Path "$home1\share\old" ) )
    Check 'bin\kicad.exe is gone' ( -not ( Test-Path "$home1\bin\kicad.exe" ) )
    Check 'new files are there' ( ( Test-Path "$home1\bin\only-new.txt" ) -and ( Test-Path "$home1\etc\new.txt" ) )
    Check 'a file of the person''s own is still there' ( Test-Path "$home1\notes.txt" )
    Check 'the Start Menu folder of the old name is gone' ( -not ( Test-Path $oldMenu ) )
    Check 'DisplayVersion' ( ( Get-Value $uninstallKey 'DisplayVersion' ) -eq '2.0.0' )
    $before = Get-Snapshot $home1
    Run 0 'new' '/S'
    Check 'the same version once more changes nothing' ( ( Get-Snapshot $home1 ) -eq $before )


    Title '/UPDATE, alone and with /S'
    Run 0 'old' '/UPDATE'
    Check-Version $home1 '1.0.0'
    Run 0 'new' '/S /UPDATE'
    Check-Version $home1 '2.0.0'
    Check-Clean $home1
    Check 'Junction was not started' ( -not ( Get-Running "$home1\bin" ) )


    Title 'Junction stays open'
    Reset-Computer
    Run 0 'old' '/S'
    $before = Get-Snapshot $home1
    $junction = Start-Program "$home1\bin\junction.exe" '600000'

    # Only to know: the installer looks for running programs itself.
    $refused = $false
    try { [IO.Directory]::Move( "$home1\bin", "$home1\bin2" ) } catch { $refused = $true }
    if( -not $refused ) { [IO.Directory]::Move( "$home1\bin2", "$home1\bin" ) }
    Write-Host "        (Windows refuses to rename bin while a program in it runs: $refused)"

    Run 3 'new' '/S'
    Check 'nothing changed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check-Clean $home1

    $update = Start-Program "$Work\new.exe" '/S /UPDATE'
    $window = Wait-Until 5 { $update.Refresh(); -not $update.HasExited -and $update.MainWindowHandle -ne 0 }
    Check "/S /UPDATE shows a window: $( if( $window ) { $update.MainWindowTitle } )" $window
    $update.WaitForExit( 60000 ) | Out-Null
    Check "and ends with exit code 3" ( $update.HasExited -and $update.ExitCode -eq 3 )
    Check 'nothing changed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check-Clean $home1
    Check 'DisplayVersion' ( ( Get-Value $uninstallKey 'DisplayVersion' ) -eq '1.0.0' )
    Stop-Program $junction


    Title 'Another program of Junction closes in time'
    $editor = Start-Program "$home1\bin\pcbnew.exe" '5000'
    Run 0 'new' '/S /UPDATE'
    Check 'it had closed by then' $editor.HasExited
    Check-Version $home1 '2.0.0'
    Check-Clean $home1


    Title 'A file of the installed version is open in a program from elsewhere'
    Reset-Computer
    Run 0 'old' '/S'
    $before = Get-Snapshot $home1
    $file = [IO.File]::Open( "$home1\share\kicad\version.txt", 'Open', 'Read', 'ReadWrite' )
    Run 3 'new' '/S'
    $file.Close()
    Check 'nothing changed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check-Clean $home1


    Title 'The new version does not start'
    Run 5 'broken' '/S'
    Check 'nothing changed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check-Clean $home1
    Run 5 'broken' '/S /UPDATE'
    Check 'nothing changed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check 'DisplayVersion' ( ( Get-Value $uninstallKey 'DisplayVersion' ) -eq '1.0.0' )


    Title 'A folder of the new version can''t be moved in'
    Run 4 'stuck' '/S'
    Check 'the old version is back' ( ( Get-Snapshot $home1 ) -eq $before )
    Check 'DisplayVersion' ( ( Get-Value $uninstallKey 'DisplayVersion' ) -eq '1.0.0' )
    Reset-Computer
    Run 4 'stuck' '/S'
    Check 'a first install leaves no program behind' ( -not ( Test-Path "$home1\bin" ) )


    Title 'Killed before anything was moved'
    Reset-Computer
    Run 0 'old' '/S'
    $before = Get-Snapshot $home1
    $slow = Start-Program "$Work\slow.exe" '/S'
    Check 'it is trying the new version' ( Wait-Until 20 { Get-Running "$home1\.update-new" } )
    Run 3 'new' '/S'        # a second one at the same time keeps out of its way
    Stop-Program $slow
    foreach( $process in @( Get-Running $home1 ) ) { Stop-Program $process }
    Check '.update-new was left behind' ( Test-Path "$home1\.update-new\bin" )
    Run 5 'broken' '/S'
    Check 'a second run that fails leaves the old version' ( ( Get-Snapshot $home1 ) -eq $before )
    Check-Clean $home1


    Title 'Killed between the moves'
    $moves = @(
        @( 'bin', '.update-old\bin' ),
        @( 'share', '.update-old\share' ),
        @( 'uninstall.exe', '.update-old\uninstall.exe' ),
        @( '.update-new\etc', 'etc' ),
        @( '.update-new\share', 'share' ),
        @( '.update-new\uninstall.exe', 'uninstall.exe' ),
        @( '.update-new\bin', 'bin' ) )

    foreach( $count in 0..$moves.Count )
    {
        foreach( $second in 'broken', 'new' )
        {
            Remove-Tree $home1
            Run 0 'old' '/S'
            $before = Get-Snapshot $home1
            Copy-Item "$Work\stage-new" "$home1\.update-new" -Recurse
            Copy-Item "$home1\uninstall.exe" "$home1\.update-new"
            New-Item -ItemType Directory "$home1\.update-old\.added\etc" | Out-Null

            foreach( $move in $moves | Select-Object -First $count )
            {
                Move-Item "$home1\$( $move[0] )" "$home1\$( $move[1] )"
            }

            Write-Host "        after $count of $( $moves.Count ) moves:"

            if( $second -eq 'broken' )
            {
                Run 5 'broken' '/S'

                if( $count -lt $moves.Count )
                {
                    Check 'the old version is back' ( ( Get-Snapshot $home1 ) -eq $before )
                }
                else
                {
                    Check-Version $home1 '2.0.0'      # that one had everything in place
                }
            }
            else
            {
                Run 0 'new' '/S'
                Check-Version $home1 '2.0.0'
                Check 'nothing of the old one is left' ( -not ( Test-Path "$home1\bin\only-old.txt" ) )
            }

            Check-Clean $home1
        }
    }


    Title 'A folder of the person''s choice'
    Reset-Computer
    $other = Join-Path $Work 'Other Place\My Junction'
    Run 0 'old' "/S /D=$other"
    Check-Version $other '1.0.0'
    Run 0 'new' "/S /UPDATE /D=$other"
    Check-Version $other '2.0.0'
    Check-Clean $other
    Run 0 'old' '/S'
    Check-Version $other '1.0.0'          # without /D= it goes where the last one went
    Check 'nothing in Program Files' ( -not ( Test-Path $home1 ) )
    $tools = Join-Path $Work 'Other Place\tools'
    New-Item -ItemType Directory "$tools\bin" | Out-Null
    Set-Content "$tools\bin\theirs.txt" 'x'
    Run 2 'new' "/S /D=$tools"
    Check 'the "bin" of something else is not touched' ( ( Get-Snapshot $tools ).StartsWith( "\bin`n\bin\theirs.txt" ) )
    Check-Clean $tools


    Title 'Uninstall'
    Reset-Computer
    Run 0 'new' '/S'
    ( Start-Program "$home1\uninstall.exe" '/S' ).WaitForExit( 60000 ) | Out-Null      # goes on in a copy of itself
    Check 'the folder is gone' ( Wait-Until 30 { -not ( Test-Path $home1 ) } )
    Check 'the registry keys are gone' ( Wait-Until 10 { -not ( Test-AnyKey ) } )
    Check 'the shortcuts are gone' ( -not ( Test-Path $menu ) )


    # From here on with a copy of it, which does not start another one and so gives its exit code.
    Title 'Uninstall while Junction is open'
    Run 0 'new' '/S'
    Copy-Item "$home1\uninstall.exe" "$Work\remove.exe"
    Set-Content "$home1\notes.txt" 'mine'
    New-Item -ItemType Directory "$home1\mine" | Out-Null
    Set-Content "$home1\mine\board.txt" 'mine'
    $before = Get-Snapshot $home1
    $open = Start-Program "$home1\bin\junction.exe" '600000'
    Start-Sleep 2
    Run 3 'remove' "/S _?=$home1"
    Check 'nothing was removed' ( ( Get-Snapshot $home1 ) -eq $before )
    Check 'it is still registered' ( Test-AnyKey )
    Stop-Program $open


    Title 'Uninstall keeps what is not Junction''s'
    Run 0 'remove' "/S _?=$home1"
    $left = ( Get-ChildItem $home1 -Recurse -Force | ForEach-Object { $_.FullName.Substring( $home1.Length + 1 ) } | Sort-Object ) -join ' '
    Check "only the person's own files are left ($left)" ( $left -eq 'mine mine\board.txt notes.txt' )
    Check 'the registry keys are gone' ( -not ( Test-AnyKey ) )


    Title 'Uninstall in a folder without a Junction'
    New-Item -ItemType Directory "$tools\share" -Force | Out-Null
    $before = Get-Snapshot $tools
    Run 2 'remove' "/S _?=$tools"
    Check 'nothing was removed' ( ( Get-Snapshot $tools ) -eq $before )
}
catch
{
    Write-Host "  FAIL  $_"
    Write-Host $_.ScriptStackTrace
    $script:failed++
}
finally
{
    Reset-Computer

    if( -not $Keep )
    {
        Remove-Tree $Work
    }
}

Write-Host ''
Write-Host "$( $script:failed ) failed, $( [Math]::Round( $clock.Elapsed.TotalSeconds ) ) s"
exit [int]( $script:failed -gt 0 )
