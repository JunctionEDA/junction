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
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * Kiface() for the wasm engine.  The desktop's is in pcbnew.cpp, which is the whole editor (every frame and dialog);
 * the native twin links that file and never starts it, so its Kiface() is an unstarted one: no settings of its own,
 * not a single-app run.  This is the same thing without the editor behind it.
 */

#include <kiface_base.h>
#include <kiway.h>

namespace
{
struct ENGINE_IFACE : KIFACE_BASE
{
    ENGINE_IFACE() :
            KIFACE_BASE( "pcbnew", KIWAY::FACE_PCB )
    {
    }

    bool OnKifaceStart( PGM_BASE* aProgram, int aCtlBits, KIWAY* aKiway ) override { return true; }

    wxWindow* CreateKiWindow( wxWindow* aParent, int aClassId, KIWAY* aKiway, int aCtlBits = 0 ) override
    {
        return nullptr;
    }

    void* IfaceOrAddress( int aDataId ) override { return nullptr; }
};
} // namespace


KIFACE_BASE& Kiface()
{
    static ENGINE_IFACE s_kiface;
    return s_kiface;
}
