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

/**
 * @file mesh_to_step.h
 * Turn a triangle-mesh 3D model (a VRML .wrl/.wrz, or anything KiCad's 3D plugins read) into a
 * STEP file: every mesh becomes faceted B-rep faces, sewn into shells, closed shells become solids,
 * coplanar facets are merged back into one face, and each part keeps its colour.
 *
 * The core (WriteMeshPartsAsStep) needs only OpenCascade, so it is tested on its own; the
 * KiCad side (ConvertModelToStep) reads the model the way the 3D viewer does.
 */

#ifndef MESH_TO_STEP_H
#define MESH_TO_STEP_H

#include <string>
#include <vector>

/// One mesh of the model: triangles in millimetres, with the colour of its material.
struct MESH_TO_STEP_PART
{
    std::vector<double>       m_positions;    ///< x, y, z of each vertex, mm
    std::vector<unsigned int> m_triangles;    ///< three vertex indices per triangle
    double                    m_rgb[3] = { 0.8, 0.8, 0.8 };   ///< 0..1
    double                    m_transparency = 0.0;           ///< 0 opaque .. 1 clear
    std::string               m_name;
};

/// What the conversion made, for the person and for the tests.
struct MESH_TO_STEP_RESULT
{
    int         m_triangles = 0;   ///< triangles read (degenerate ones are not counted)
    int         m_faces = 0;       ///< B-rep faces written, after merging coplanar facets
    int         m_solids = 0;      ///< closed shells written as solids
    int         m_shells = 0;      ///< open shells written as they are
    double      m_bbox[6] = { 0, 0, 0, 0, 0, 0 };   ///< xmin, ymin, zmin, xmax, ymax, zmax (mm)
    std::string m_error;
};

/**
 * Write @a aParts as one STEP (AP214, mm) product named @a aProductName at @a aOutPath.
 * Parts with the same colour are kept apart, so a model's body, pins and marking stay separate
 * solids with their own colours.
 */
bool WriteMeshPartsAsStep( const std::vector<MESH_TO_STEP_PART>& aParts, const std::string& aOutPath,
                           const std::string& aProductName, MESH_TO_STEP_RESULT& aResult );

#ifndef MESH_TO_STEP_CORE_ONLY

#include <wx/string.h>

class S3D_CACHE;

/**
 * Read the model at @a aModelFile with KiCad's 3D plugins (the same reader the 3D viewer uses, so
 * a VRML file's legacy 0.1 inch units come out in mm exactly as the viewer places them) and write
 * it as STEP to @a aOutFile.  The STEP model needs the footprint's offset, rotation and scale
 * unchanged.
 */
bool ConvertModelToStep( S3D_CACHE* aCache, const wxString& aModelFile, const wxString& aOutFile,
                         MESH_TO_STEP_RESULT& aResult );

#endif

#endif // MESH_TO_STEP_H
