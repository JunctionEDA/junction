/*
 * Junction engine: the headless KiCad runtime every engine module starts (the program object,
 * the settings manager, the thread pool, the library manager), and the native stand-ins for
 * the two Emscripten names the engines use.
 *
 * The PGM_BASE subclass is adapted from pcbjam's wasm/cli/pcb_convert_main.cpp
 * (https://github.com/atopile/pcbjam, forked from emergence-engineering/pcbjam), free software
 * under the GNU General Public License version 3, the licence of KiCad and of this program.
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE.  See the GNU General Public License for more details.
 */

#ifndef JUNCTION_ENGINE_RUNTIME_H
#define JUNCTION_ENGINE_RUNTIME_H

#include <cstdio>
#include <cstdlib>
#include <memory>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
// The same engine as a native program (the junction_engine target): what the desktop's own
// build of this code answers, for comparing with the wasm module and timing it.
#include <chrono>
#include <iostream>
#include <bs_thread_pool.hpp>
#define EMSCRIPTEN_KEEPALIVE
inline double emscripten_get_now()
{
    using namespace std::chrono;
    return duration<double, std::milli>( steady_clock::now().time_since_epoch() ).count();
}
#endif

#include <wx/filename.h>
#include <wx/string.h>

#include <libraries/library_manager.h>
#include <pgm_base.h>
#include <settings/settings_manager.h>

namespace JX
{
inline int& Threads()
{
    static int s_threads = 1;
    return s_threads;
}

class ENGINE_PGM : public PGM_BASE
{
public:
    void MacOpenFile( const wxString& ) override {}
    void CreateSettingsManager() { m_settings_manager = std::make_unique<SETTINGS_MANAGER>(); }
#ifdef __EMSCRIPTEN__
    void CreateSingleton() { m_singleton.Init(); }
#else
    // KICAD_SINGLETON::Init is not exported from kicommon; the native twin makes the pool itself
    void CreateSingleton() { m_singleton.m_ThreadPool = new BS::priority_thread_pool( 1 ); }
#endif
    void CreateLibraryManager() { m_library_manager = std::make_unique<LIBRARY_MANAGER>(); }
};

inline void trace( const char* aMsg )
{
    if( std::getenv( "JX_TRACE" ) )
        std::fprintf( stderr, "[engine] %s\n", aMsg );
}

inline SETTINGS_MANAGER& kiRuntime()
{
    static SETTINGS_MANAGER* s_manager = nullptr;

    if( !s_manager )
    {
        setenv( "KICAD_CONFIG_HOME", "/tmp/jx-config", 0 );

        // The thread pool size is latched by the first ADVANCED_CFG read.
        {
            wxFileName advCfg( wxString::FromUTF8( std::getenv( "KICAD_CONFIG_HOME" ) ),
                               wxS( "kicad_advanced" ) );

            if( !advCfg.DirExists() )
                advCfg.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );

            if( FILE* f = std::fopen( advCfg.GetFullPath().ToUTF8(), "wb" ) )
            {
                std::fprintf( f, "MaximumThreads=%d\n", Threads() );
                std::fclose( f );
            }
        }

        trace( "runtime: pgm" );
        ENGINE_PGM* pgm = new ENGINE_PGM();
        SetPgm( pgm );
        trace( "runtime: settings manager" );
        pgm->CreateSettingsManager();
        trace( "runtime: thread pool" );
        pgm->CreateSingleton();
        trace( "runtime: library manager" );
        pgm->CreateLibraryManager();
        s_manager = &pgm->GetSettingsManager();
        trace( "runtime: ready" );
    }

    return *s_manager;
}

} // namespace JX

#endif
