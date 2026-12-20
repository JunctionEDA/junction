/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include <algorithm>

#include <wx/dir.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/stdpaths.h>
#include <wx/string.h>
#include <wx/utils.h>
#include <wx/msgdlg.h>

#include <kiplatform/environment.h>
#include <paths.h>
#include <config.h>
#include <build_version.h>
#include <macros.h>
#include <wx_filename.h>


void PATHS::getUserDocumentPath( wxFileName& aPath )
{
    wxString envPath;

    if( wxGetEnv( wxT( "KICAD_DOCUMENTS_HOME" ), &envPath ) )
        aPath.AssignDir( envPath );
    else
        aPath.AssignDir( KIPLATFORM::ENV::GetDocumentsPath() );

    aPath.AppendDir( KICAD_PATH_STR );
    aPath.AppendDir( GetMajorMinorVersion().ToStdString() );
}


wxString PATHS::GetUserPluginsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "plugins" ) );

    return tmp.GetPath();
}


wxString PATHS::GetUserTeamLibrariesPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "team-libraries" ) );

    return tmp.GetPath();
}


wxString PATHS::GetUserScriptingPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "scripting" ) );

    return tmp.GetPath();
}


wxString PATHS::GetUserTemplatesPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "template" ) );

    return tmp.GetPathWithSep();
}


wxString PATHS::GetDefaultUserSymbolsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "symbols" ) );

    return tmp.GetPath();
}


wxString PATHS::GetDefaultUserFootprintsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "footprints" ) );

    return tmp.GetPath();
}


wxString PATHS::GetDefaultUserDesignBlocksPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "blocks" ) );

    return tmp.GetPath();
}


wxString PATHS::GetDefaultUser3DModelsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "3dmodels" ) );

    return tmp.GetPath();
}


wxString PATHS::GetDefault3rdPartyPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "3rdparty" ) );

    return tmp.GetAbsolutePath();
}


wxString PATHS::GetDefaultUserProjectsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "projects" ) );

    return tmp.GetPath();
}


#if defined( __WXMAC__ )
/**
 * Get the main .app bundle root with symlinks resolved.
 * Handles both main KiCad binaries and aux binaries inside the bundle.
 * This is the single source of truth for bundle root resolution on macOS.
 */
static wxString getOSXBundleRoot()
{
    static wxString bundleRoot;

    if( bundleRoot.empty() )
    {
        wxFileName fn( wxStandardPaths::Get().GetExecutablePath() );
        WX_FILENAME::ResolvePossibleSymlinks( fn );
        fn.SetFullName( wxEmptyString ); // Remove binary name

        // Navigate from .../Contents/MacOS/ up to the .app bundle root
        // e.g., /Applications/KiCad/KiCad.app/Contents/MacOS -> /Applications/KiCad/KiCad.app
        if( fn.GetDirCount() >= 2 && fn.GetDirs().Last() == wxT( "MacOS" ) )
        {
            fn.RemoveLastDir(); // MacOS
            fn.RemoveLastDir(); // Contents
        }

        // Handle aux binaries inside main bundle
        // From: .../main.app/Contents/Applications/standalone.app
        // To:   .../main.app
        const wxArrayString dirs = fn.GetDirs();
        if( dirs.GetCount() >= 4 && dirs[dirs.GetCount() - 2] == wxT( "Applications" )
            && dirs[dirs.GetCount() - 4].Lower().EndsWith( wxT( "app" ) ) )
        {
            fn.RemoveLastDir(); // standalone.app
            fn.RemoveLastDir(); // Applications
            fn.RemoveLastDir(); // Contents
        }

        bundleRoot = fn.GetPath();
    }

    return bundleRoot;
}
#endif


wxString PATHS::GetStockDataPath( bool aRespectRunFromBuildDir )
{
    wxString path;

    if( aRespectRunFromBuildDir && RunningFromBuildDir() )
    {
        // Allow debugging from build dir by placing relevant files/folders in the build root
        path = GetBuildRoot();

#if defined( __WXMAC__ )
        // KICAD_RUN_FROM_BUILD_DIR can be set outside a build tree
        if( path.IsEmpty() )
        {
            wxFileName fn;
            fn.AssignDir( getOSXBundleRoot() );
            fn.RemoveLastDir(); // Above the .app bundle
            fn.RemoveLastDir(); // Above the target subdirectory to build root
            path = fn.GetPath();
        }
#elif defined( __WXMSW__ )
        // KICAD_RUN_FROM_BUILD_DIR can be set outside a build tree
        if( path.IsEmpty() )
            path = getWindowsKiCadRoot();
#else
        wxASSERT_MSG( !path.IsEmpty(), wxString::Format( wxT( "Could not find build root directory above %s" ),
                                                         GetExecutablePath() ) );
#endif
    }
    else if( wxGetEnv( wxT( "KICAD_STOCK_DATA_HOME" ), &path ) && !path.IsEmpty() )
    {
        return path;
    }
    else
    {
#if defined( __WXMAC__ )
        path = GetOSXKicadDataDir();
#elif defined( __WXMSW__ )
        path = getWindowsKiCadRoot() + wxT( "share/kicad" );
#else
        path = wxString::FromUTF8Unchecked( KICAD_DATA );
#endif
    }

    return path;
}


#ifdef _WIN32

wxString PATHS::GetWindowsBaseSharePath()
{
    return getWindowsKiCadRoot() + wxT( "share\\" );
}

#endif


static bool     s_stockProbed = false;
static wxString s_stockFound;
static int      s_stockVersion = 0;


wxString PATHS::GetManagedLibrariesPath()
{
    wxString dir;

    // Tests point this somewhere of their own.
    if( wxGetEnv( wxS( "JUNCTION_LIBRARIES_DIR" ), &dir ) && !dir.IsEmpty() )
        return dir;

    wxFileName fn;

#if defined( __WXMAC__ )
    fn.AssignDir( GetOSXKicadUserDataDir() );
    fn.RemoveLastDir();
    fn.AppendDir( wxS( "Junction" ) );
#elif defined( __WXMSW__ )
    fn.AssignDir( wxStandardPaths::Get().GetUserLocalDataDir() );
    fn.RemoveLastDir();
    fn.AppendDir( wxS( "Junction" ) );
#else
    wxString dataHome;

    if( !wxGetEnv( wxS( "XDG_DATA_HOME" ), &dataHome ) || dataHome.IsEmpty() )
        dataHome = wxGetHomeDir() + wxS( "/.local/share" );

    fn.AssignDir( dataHome );
    fn.AppendDir( wxS( "junction" ) );
#endif

    fn.AppendDir( wxS( "standard-libraries" ) );
    return fn.GetPath();
}


void PATHS::ForgetStockLibraryProbe()
{
    s_stockProbed = false;
    s_stockFound.clear();
    s_stockVersion = 0;
}


int PATHS::LibrarySetVersion( const wxString& aDir )
{
    wxFileName symbols;
    symbols.AssignDir( aDir );
    symbols.AppendDir( wxS( "symbols" ) );

    if( !symbols.DirExists() )
        return 0;

    // The standard library table names the version it was written for in its path variables:
    // "${KICAD10_SYMBOL_DIR}/Device.kicad_symdir", "${KICAD9_SYMBOL_DIR}/Device.kicad_sym".
    wxFileName table( aDir, wxS( "sym-lib-table" ) );
    table.AppendDir( wxS( "template" ) );

    wxFFile file;

    if( table.FileExists() && file.Open( table.GetFullPath(), wxS( "r" ) ) )
    {
        wxString text;
        file.ReadAll( &text );

        const wxString marker = wxS( "${KICAD" );
        size_t         pos = text.find( marker );
        int            version = 0;

        while( pos != wxString::npos )
        {
            size_t   end = pos + marker.length();
            wxString digits;

            while( end < text.length() && wxIsdigit( text[end] ) )
                digits += text[end++];

            if( !digits.IsEmpty() && text.Mid( end, 11 ) == wxS( "_SYMBOL_DIR" ) )
                version = std::max( version, wxAtoi( digits ) );

            pos = text.find( marker, end );
        }

        if( version > 0 )
            return version;

        // A table without path variables (the deprecated KICAD_SYMBOL_DIR): KiCad 5 or older.
        if( text.Contains( wxS( "KICAD_SYMBOL_DIR" ) ) )
            return 5;
    }

    // No table: tell by the libraries themselves.  A folder per library since KiCad 10, a file
    // per library before; KiCad 5 had .lib files.
    wxDir    dir( symbols.GetPath() );
    wxString name;

    if( dir.IsOpened() )
    {
        if( dir.GetFirst( &name, wxS( "*.kicad_symdir" ), wxDIR_DIRS ) )
            return 10;

        if( dir.GetFirst( &name, wxS( "*.kicad_sym" ), wxDIR_FILES ) )
            return 6;

        if( dir.GetFirst( &name, wxS( "*.lib" ), wxDIR_FILES ) )
            return 5;
    }

    return 0;
}


/// Libraries older than this are laid out differently from the tables this program writes.
static const int CURRENT_LIBRARY_VERSION = 10;


/**
 * The standard libraries: this program's own library folder when it has them, else an installed
 * stock KiCad's (version 10 or newer), else the copy Junction downloaded itself
 * (GetManagedLibrariesPath).  An installed KiCad older than 10 is used only when there is none
 * of those, as a stopgap until the download: its libraries are one file per library where
 * KiCad 10's are a folder per library, so tables written for one do not find the other.
 * The probe runs once per process, or again after ForgetStockLibraryProbe().
 */
static wxString withStockInstallFallback( const wxString& aOwnPath )
{
    if( !s_stockProbed )
    {
        s_stockProbed = true;
        s_stockFound.clear();
        s_stockVersion = 0;

        wxArrayString candidates;
        candidates.Add( aOwnPath );

#if defined( __WXMAC__ )
        candidates.Add( wxS( "/Applications/KiCad/KiCad.app/Contents/SharedSupport" ) );
        candidates.Add( wxGetHomeDir()
                        + wxS( "/Applications/KiCad/KiCad.app/Contents/SharedSupport" ) );
#elif defined( __WXMSW__ )
        // Official installers: C:\\Program Files\\KiCad\\<version>\\share\\kicad
        wxString programFiles;

        if( !wxGetEnv( wxS( "ProgramW6432" ), &programFiles ) || programFiles.IsEmpty() )
            programFiles = wxS( "C:\\Program Files" );

        wxDir root( programFiles + wxS( "\\KiCad" ) );

        if( root.IsOpened() )
        {
            wxString      sub;
            wxArrayString versions;

            for( bool more = root.GetFirst( &sub, wxEmptyString, wxDIR_DIRS ); more;
                 more = root.GetNext( &sub ) )
            {
                versions.Add( sub );
            }

            // Newest install first ("10.0" above "9.0").
            versions.Sort(
                    []( const wxString& a, const wxString& b ) -> int
                    {
                        double va = wxAtof( a );
                        double vb = wxAtof( b );
                        return va < vb ? 1 : ( vb < va ? -1 : 0 );
                    } );

            for( const wxString& version : versions )
                candidates.Add( programFiles + wxS( "\\KiCad\\" ) + version
                                + wxS( "\\share\\kicad" ) );
        }
#else
        candidates.Add( wxS( "/usr/share/kicad" ) );
        candidates.Add( wxS( "/usr/local/share/kicad" ) );
#endif

        // A test (or a user who wants Junction's own copy) can leave installed KiCads out.
        if( wxGetEnv( wxS( "JUNCTION_IGNORE_KICAD_INSTALL" ), nullptr ) )
        {
            candidates.clear();
            candidates.Add( aOwnPath );
        }

        candidates.Add( PATHS::GetManagedLibrariesPath() );

        wxString older;
        int      olderVersion = 0;

        for( const wxString& candidate : candidates )
        {
            const int version = PATHS::LibrarySetVersion( candidate );

            if( version >= CURRENT_LIBRARY_VERSION )
            {
                s_stockFound = candidate;
                s_stockVersion = version;
                break;
            }

            if( version > olderVersion )
            {
                older = candidate;
                olderVersion = version;
            }
        }

        if( s_stockFound.IsEmpty() && !older.IsEmpty() )
        {
            s_stockFound = older;
            s_stockVersion = olderVersion;
        }
    }

    return s_stockFound.IsEmpty() ? aOwnPath : s_stockFound;
}


int PATHS::GetStockLibraryVersion()
{
    GetStockEDALibraryPath();
    return s_stockVersion;
}


/// The library folder of this program itself, whether or not it holds any libraries.
static wxString ownEDALibraryPath()
{
    wxString path;

#if defined( __WXMAC__ )
    path = PATHS::GetOSXKicadMachineDataDir();
#elif defined( __WXMSW__ )
    path = PATHS::GetStockDataPath( false );
#else
    if( wxGetEnv( wxT( "APPDIR" ), &path ) )
        path += wxT( "/share/kicad" );
    else
        path = wxString::FromUTF8Unchecked( KICAD_LIBRARY_DATA );
#endif

    return path;
}


wxString PATHS::GetStockEDALibraryPath()
{
    return withStockInstallFallback( ownEDALibraryPath() );
}


wxString PATHS::GetStockSymbolsPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockEDALibraryPath() );
    fn.AppendDir( "symbols" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockFootprintsPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockEDALibraryPath() );
    fn.AppendDir( "footprints" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockDesignBlocksPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockEDALibraryPath() );
    fn.AppendDir( "blocks" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStock3dmodelsPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockEDALibraryPath() );
    fn.AppendDir( "3dmodels" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockScriptingPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockDataPath() );
    fn.AppendDir( "scripting" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockTemplatesPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockEDALibraryPath() );
    fn.AppendDir( "template" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetLocaleDataPath()
{
    wxFileName fn;
    
    fn.AssignDir( GetStockDataPath() );
    fn.AppendDir( "internat" );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockPluginsPath()
{
    wxFileName fn;

#if defined( __WXMSW__ )
    fn.AssignDir( GetExecutablePath() );
    fn.AppendDir( wxT( "scripting" ) );
#else
    fn.AssignDir( PATHS::GetStockDataPath( false ) );
#endif
    fn.AppendDir( wxT( "plugins" ) );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockPlugins3DPath()
{
    wxFileName fn;

#if defined( __WXMSW__ )
    if( RunningFromBuildDir() )
    {
        fn.AssignDir( getWindowsKiCadRoot() );
    }
    else
    {
        fn.AssignDir( GetExecutablePath() );
    }

    fn.AppendDir( wxT( "plugins" ) );
#elif defined( __WXMAC__ )
    fn.AssignDir( getOSXBundleRoot() );
    fn.AppendDir( wxT( "Contents" ) );
    fn.AppendDir( wxT( "PlugIns" ) );
#else
    wxString envPath;

    if( RunningFromBuildDir() )
    {
        fn.Assign( wxStandardPaths::Get().GetExecutablePath() );
        fn.AppendDir( wxT( ".." ) );
        fn.AppendDir( wxT( "plugins" ) );
    }
    // AppImages have a different path to the plugins, otherwise we end up with host system
    // plugins being loaded.
    else if( wxGetEnv( wxT( "APPDIR" ), &envPath ) )
    {
        fn.Assign( envPath, wxEmptyString );
        fn.AppendDir( wxT( "usr" ) );
        fn.AppendDir( wxT( "lib" ) );
        fn.AppendDir( wxT( "x86_64-linux-gnu" ) );
        fn.AppendDir( wxT( "kicad" ) );
        fn.AppendDir( wxT( "plugins" ) );
    }
    else
    {
        // KICAD_PLUGINDIR = CMAKE_INSTALL_FULL_LIBDIR path is the absolute path
        // corresponding to the install path used for constructing KICAD_USER_PLUGIN
        wxString tfname = wxString::FromUTF8Unchecked( KICAD_PLUGINDIR );
        fn.Assign( tfname, "" );
        fn.AppendDir( wxT( "kicad" ) );
        fn.AppendDir( wxT( "plugins" ) );

        // The Junction Linux tarball runs from wherever it was extracted, so the
        // compiled-in plugin directory is absent; look beside the executable instead.
        if( !fn.DirExists() )
        {
            for( const wxString& libDir : { wxString( wxT( "lib/x86_64-linux-gnu" ) ),
                                            wxString( wxT( "lib64" ) ),
                                            wxString( wxT( "lib" ) ) } )
            {
                wxFileName rel;
                rel.AssignDir( wxFileName( wxStandardPaths::Get().GetExecutablePath() ).GetPath() );
                rel.RemoveLastDir();
                rel.AppendDir( libDir.BeforeFirst( '/' ) );

                if( libDir.Contains( wxT( "/" ) ) )
                    rel.AppendDir( libDir.AfterFirst( '/' ) );

                rel.AppendDir( wxT( "kicad" ) );
                rel.AppendDir( wxT( "plugins" ) );

                if( rel.DirExists() )
                {
                    fn = rel;
                    break;
                }
            }
        }
    }
#endif

    fn.AppendDir( wxT( "3d" ) );

    return fn.GetPathWithSep();
}


wxString PATHS::GetStockDemosPath()
{
    wxFileName fn;

    fn.AssignDir( PATHS::GetStockDataPath( false ) );
    fn.AppendDir( wxT( "demos" ) );

    return fn.GetPathWithSep();
}


wxString PATHS::GetUserCachePath()
{
    wxString   envPath;
    wxFileName tmp;

    tmp.AssignDir( KIPLATFORM::ENV::GetUserCachePath() );

    // Use KICAD_CACHE_HOME to allow the user to force a specific cache path.
    if( wxGetEnv( wxT( "KICAD_CACHE_HOME" ), &envPath ) && !envPath.IsEmpty() )
    {
        // Override the assignment above with KICAD_CACHE_HOME
        tmp.AssignDir( envPath );
    }

    tmp.AppendDir( KICAD_PATH_STR );
    tmp.AppendDir( GetMajorMinorVersion().ToStdString() );

    return tmp.GetPathWithSep();
}


wxString PATHS::GetDocumentationPath()
{
    wxString path;

#if defined( __WXMAC__ )
    path = GetOSXKicadDataDir();
#elif defined( __WXMSW__ )
    path = getWindowsKiCadRoot() + wxT( "share/doc/kicad" );
#else
    path = wxString::FromUTF8Unchecked( KICAD_DOCS );
#endif

    return path;
}


wxString PATHS::GetLogsPath()
{
    wxFileName tmp;
    getUserDocumentPath( tmp );

    tmp.AppendDir( wxT( "logs" ) );

    return tmp.GetPath();
}


bool PATHS::EnsurePathExists( const wxString& aPath, bool aPathToFile )
{
    wxString   pathString = aPath;
    if( !aPathToFile )
    {
        // ensures the path is treated fully as directory
        pathString += wxFileName::GetPathSeparator();
    }

    wxFileName path( pathString );
    if( !path.MakeAbsolute() )
    {
        return false;
    }

    if( !wxFileName::DirExists( path.GetPath() ) )
    {
        if( !wxFileName::Mkdir( path.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
        {
            return false;
        }
    }

    return true;
}


void PATHS::EnsureUserPathsExist()
{
    EnsurePathExists( GetUserCachePath() );
    EnsurePathExists( GetUserPluginsPath() );
    EnsurePathExists( GetUserScriptingPath() );
    EnsurePathExists( GetUserTemplatesPath() );
    EnsurePathExists( GetDefaultUserProjectsPath() );
    EnsurePathExists( GetDefaultUserSymbolsPath() );
    EnsurePathExists( GetDefaultUserFootprintsPath() );
    EnsurePathExists( GetDefaultUser3DModelsPath() );
    EnsurePathExists( GetDefault3rdPartyPath() );

#ifdef _WIN32
    // Warn about Controlled folder access
    wxFileName tmp;
    getUserDocumentPath( tmp );

    if( !tmp.DirExists() )
    {
        wxString msg = wxString::Format(
                _( "Junction was unable to use '%s'.\n"
                   "\n"
                   "1. Disable 'Controlled folder access' in Windows settings or Group Policy\n"
                   "2. Make sure no other antivirus software interferes with Junction\n"
                   "3. Make sure you have correct permissions set up" ),
                tmp.GetPath() );

        wxMessageBox( msg, _( "Warning" ), wxICON_WARNING );
    }
#endif
}


#ifdef __WXMAC__
wxString PATHS::GetOSXKicadUserDataDir()
{
    // According to wxWidgets documentation for GetUserDataDir:
    // Mac: ~/Library/Application Support/appname
    wxFileName udir( wxStandardPaths::Get().GetUserDataDir(), wxEmptyString );

    // Since appname is different if started via launcher or standalone binary
    // map all to "kicad" here
    udir.RemoveLastDir();
    udir.AppendDir(  wxT( "kicad" ) );

    return udir.GetPath();
}


wxString PATHS::GetOSXKicadMachineDataDir()
{
    // 6.0 forward:  Same as the main data dir
    return GetOSXKicadDataDir();
}


wxString PATHS::GetOSXKicadDataDir()
{
    wxFileName ddir;
    ddir.AssignDir( getOSXBundleRoot() );
    ddir.AppendDir( wxT( "Contents" ) );
    ddir.AppendDir( wxT( "SharedSupport" ) );
    return ddir.GetPath();
}
#endif


#ifdef _WIN32
wxString PATHS::GetWindowsFontConfigDir()
{
    wxFileName fn;
    fn.AssignDir( getWindowsKiCadRoot() );
    fn.AppendDir( wxS( "etc" ) );
    fn.AppendDir( wxS( "fonts" ) );

    return fn.GetPathWithSep();
}


wxString PATHS::getWindowsKiCadRoot()
{
    wxFileName root( GetExecutablePath() +  wxT( "/../" ) );
    root.MakeAbsolute();

    return root.GetPathWithSep();
}
#endif


wxString PATHS::GetUserSettingsPath()
{
    static wxString user_settings_path;

    if( user_settings_path.empty() )
        user_settings_path = CalculateUserSettingsPath();

    return user_settings_path;
}


wxString PATHS::CalculateUserSettingsPath( bool aIncludeVer, bool aUseEnv )
{
    wxFileName cfgpath;

    // http://docs.wxwidgets.org/3.0/classwx_standard_paths.html#a7c7cf595d94d29147360d031647476b0

    wxString envstr;
    if( aUseEnv && wxGetEnv( wxT( "KICAD_CONFIG_HOME" ), &envstr ) && !envstr.IsEmpty() )
    {
        // Override the assignment above with KICAD_CONFIG_HOME
        cfgpath.AssignDir( envstr );
    }
    else
    {
        cfgpath.AssignDir( KIPLATFORM::ENV::GetUserConfigPath() );

        cfgpath.AppendDir( TO_STR( KICAD_CONFIG_DIR ) );
    }

    if( aIncludeVer )
        cfgpath.AppendDir( GetMajorMinorVersion().ToStdString() );

    return cfgpath.GetPath();
}


const wxString& PATHS::GetExecutablePath()
{
    static wxString exe_path;

    if( exe_path.empty() )
    {
#ifdef __WXMAC__
        // Use bundle root helper which handles symlink resolution and aux binaries
        exe_path = getOSXBundleRoot() + wxT( "/" );
#else
        wxString envPath;

        // When running inside an AppImage, the bundled ld-linux is invoked as a wrapper
        // which causes /proc/self/exe to resolve to the dynamic linker rather than the
        // actual binary. Use APPDIR to construct the correct executable path.
        if( wxGetEnv( wxT( "APPDIR" ), &envPath ) )
        {
            envPath.Replace( WIN_STRING_DIR_SEP, UNIX_STRING_DIR_SEP );

            if( !envPath.EndsWith( wxT( "/" ) ) )
                envPath += wxT( "/" );

            exe_path = envPath + wxT( "usr/bin/" );
        }
        else
        {
            wxString bin_dir = wxStandardPaths::Get().GetExecutablePath();

            // Use unix notation for paths. I am not sure this is a good idea,
            // but it simplifies compatibility between Windows and Unices.
            // However it is a potential problem in path handling under Windows.
            bin_dir.Replace( WIN_STRING_DIR_SEP, UNIX_STRING_DIR_SEP );

            // Remove file name form command line:
            while( bin_dir.Last() != '/' && !bin_dir.IsEmpty() )
                bin_dir.RemoveLast();

            exe_path = bin_dir;
        }
#endif
    }

    return exe_path;
}


wxString PATHS::GetExecutableDir()
{
#ifdef __WXMAC__
    // The bundle root resolves symlinks and auxiliary bundles, unlike the raw executable path
    wxFileName root = wxFileName::DirName( getOSXBundleRoot() );

    if( !root.GetDirs().IsEmpty() && root.GetDirs().Last().Lower().EndsWith( wxS( ".app" ) ) )
    {
        root.AppendDir( wxS( "Contents" ) );
        root.AppendDir( wxS( "MacOS" ) );
    }

    return root.GetPath();
#else
    // Unlike wxStandardPaths this knows the AppImage layout
    return wxFileName::DirName( GetExecutablePath() ).GetPath();
#endif
}


std::vector<wxString> PATHS::GetToolDirectories( const wxString& aExecutableDir )
{
    std::vector<wxString> dirs;

    if( aExecutableDir.IsEmpty() )
        return dirs;

    dirs.emplace_back( wxFileName::DirName( aExecutableDir ).GetPath() );

    // A macOS bundle keeps Python under Contents/Frameworks, probed on all platforms for testability
    wxFileName python = wxFileName::DirName( aExecutableDir );
    python.RemoveLastDir();
    python.AppendDir( wxS( "Frameworks" ) );
    python.AppendDir( wxS( "Python.framework" ) );
    python.AppendDir( wxS( "Versions" ) );
    python.AppendDir( wxS( "Current" ) );
    python.AppendDir( wxS( "bin" ) );

    if( python.DirExists() )
        dirs.emplace_back( python.GetPath() );

    return dirs;
}


wxString PATHS::ResolveSiblingExecutable( const wxString& aBaseName )
{
#ifdef __WXMAC__
    // GetExecutablePath() returns the bundle root on macOS, but sibling binaries
    // live next to the running executable in Contents/MacOS.
    wxFileName sibling( wxFileName( wxStandardPaths::Get().GetExecutablePath() ).GetPath(), aBaseName );
#else
    wxFileName sibling( GetExecutablePath(), aBaseName );
#endif

#ifdef _WIN32
    sibling.SetExt( wxT( "exe" ) );
#endif

    if( !sibling.FileExists() )
        return wxEmptyString;

    return sibling.GetFullPath();
}


const wxString& PATHS::GetBuildRoot()
{
    static const wxString buildRoot = FindKiCadBuildRoot( GetExecutablePath() );

    return buildRoot;
}


bool PATHS::RunningFromBuildDir()
{
#if defined( __WXMAC__ ) || defined( __WXMSW__ )
    // The build root only locates stock data here; running from the tree stays opt-in
    return wxGetEnv( wxT( "KICAD_RUN_FROM_BUILD_DIR" ), nullptr );
#else
    return wxGetEnv( wxT( "KICAD_RUN_FROM_BUILD_DIR" ), nullptr ) || !GetBuildRoot().IsEmpty();
#endif
}


wxString PATHS::FindKiCadBuildRoot( const wxString& aExecutablePath )
{
    if( aExecutablePath.IsEmpty() )
        return wxEmptyString;

    // We don't have a perfect way to spot a build directory (e.g. when archived as artifacts in
    // CI) but we can assume that the build directory will have a schemas directory that contains
    // JSON files, as that's one of the things that we use this path for.
    const auto looksLikeBuildDir = []( const wxFileName& aPath ) -> bool
    {
        const wxDir schemaDir( aPath.GetPathWithSep() + wxT( "schemas" ) );

        if( !schemaDir.IsOpened() )
            return false;

        wxString filename;
        return schemaDir.GetFirst( &filename, wxT( "*.json" ), wxDIR_FILES );
    };

    wxFileName fn;

    if( aExecutablePath.EndsWith( wxT( "/" ) ) || aExecutablePath.EndsWith( wxT( "\\" ) ) )
        fn.AssignDir( aExecutablePath );
    else
        fn.Assign( aExecutablePath );

    while( fn.GetDirCount() > 0 && !looksLikeBuildDir( fn ) )
        fn.RemoveLastDir();

    if( fn.GetDirCount() == 0 )
        return wxEmptyString;

    return fn.GetPath();
}
