/*
 * This program source code file is part of Junction, a KiCad fork.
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
 * @file dialog_autoroute.h
 * Route > Autoroute... (the web editor's router/ui.ts): the options, a progress window while the shared C++ router
 * (analysis/autoroute) runs on a worker thread, and what it laid committed as one undoable step.
 */

#pragma once

class PCB_EDIT_FRAME;

namespace ANALYSIS
{
/// Ask for the options, route, commit.  Returns once the run is over (or was not started).
void RunAutoroute( PCB_EDIT_FRAME* aFrame );
}
