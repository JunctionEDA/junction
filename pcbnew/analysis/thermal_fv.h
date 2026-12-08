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
 * @file thermal_fv.h
 * Steady 3D heat conduction on a rectilinear (non-uniform Cartesian) grid by finite volumes: anisotropic
 * conductivity per cell, heat per cell, and every face that touches no other solid loses heat to the air by
 * natural and forced convection and radiation, whose coefficients follow the surface temperature until the
 * solution settles.  Faces can also be tied to a fixed temperature (cold plate, clamp) through a contact
 * coefficient, or to the ambient through a given conductance (a heatsink).
 *
 * The same scheme as the Cartesian solvers of the commercial board thermal tools: one unknown per solid cell,
 * a seven-point stencil, harmonic face conductances, so a 35 um copper foil and a 1 mm package body sit side
 * by side without a body-fitted mesh.  Pure numerics: no KiCad types, so it is tested on its own.
 */

#ifndef THERMAL_FV_H
#define THERMAL_FV_H

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace ANALYSIS
{
namespace FV
{

constexpr double SIGMA = 5.670374e-8;

/// Faces of a cell: -x, +x, -y, +y, -z, +z.
enum FACE_DIR : int { XN = 0, XP, YN, YP, ZN, ZP };

/// How a group of exposed faces sheds heat to the air.
struct SURFACE_GROUP
{
    std::string name;
    double      length = 0.01;       ///< characteristic length of its horizontal faces, m
    double      height = 0.01;       ///< characteristic length (height) of its vertical faces, m
    double      emissivity = 0.9;
    double      hFixed = -1;         ///< a given convection coefficient (W/m2K) in place of the correlations
    double      seriesR = 0;         ///< a thin coat between the cell and the air (solder mask), m2K/W
    bool        adiabatic = false;   ///< loses nothing (insulated)
};

/// A face tied to something other than the air.
struct FACE_LINK
{
    int    cell = -1;      ///< cell index (i + nx (j + ny k))
    int    dir = ZP;
    double g = 0;          ///< conductance from the face to the target, W/K (the cell's half is added)
    double temp = 0;       ///< the target's temperature, C
    int    tag = -1;       ///< whose sink it is (reported per tag)
};

struct MODEL
{
    std::vector<double> x, y, z;    ///< cell edges, m (z up)
    std::vector<float>  kx, ky, kz; ///< W/m K per cell; kx <= 0 is empty space
    std::vector<double> q;          ///< W per cell
    std::vector<int16_t> group;     ///< surface group of a cell's exposed faces
    std::vector<SURFACE_GROUP> groups;
    std::vector<FACE_LINK>     links; ///< faces tied to a fixed temperature (their air loss is replaced)

    double ambient = 25;     ///< C
    double airflow = 0;      ///< m/s over every face
    double flowLength = 0.1; ///< m, along the flow
    int    gravity = 2;      ///< the axis gravity runs along: 2 = -z (board flat), 1 = +y (standing, KiCad's y down)

    int nx() const { return (int) x.size() - 1; }
    int ny() const { return (int) y.size() - 1; }
    int nz() const { return (int) z.size() - 1; }
    int Cells() const { return nx() * ny() * nz(); }
    int At( int i, int j, int k ) const { return i + nx() * ( j + ny() * k ); }
    bool Solid( int c ) const { return kx[c] > 0; }

    /// Sized for the grid: every cell empty, no heat, group 0.
    void Allocate();
};

struct SOLVE_OPTIONS
{
    double tolK = 0.01;       ///< stop when no cell moves more than this between coefficient updates
    int    maxOuter = 40;
    double cgTol = 1e-8;      ///< relative residual
    int    maxCg = 20000;
    bool   multigrid = true;  ///< algebraic multigrid preconditioner (else incomplete Cholesky)
};

struct GROUP_FLOW
{
    double convW = 0, radW = 0, area = 0, meanH = 0;
};

struct RESULT
{
    std::vector<double> t;           ///< C per cell (ambient in empty cells)
    int    unknowns = 0, outer = 0, cgIterations = 0;
    bool   settled = false;
    double residual = 0;
    double inW = 0, toAirW = 0, toLinksW = 0;
    std::vector<GROUP_FLOW> groups;
    std::vector<double>     linkW;   ///< W into each link
};

/// The model's exposed faces and the matrix, kept so the coupling (linear) solves reuse the settled air
/// coefficients.
struct AMG;

class SOLVER
{
public:
    explicit SOLVER( const MODEL& aModel );

    /// The settled steady state with the model's heat.
    RESULT Solve( const SOLVE_OPTIONS& aOpt = SOLVE_OPTIONS() );

    /// With every coefficient frozen as the last Solve left it: the rise over the ambient (and over the links'
    /// temperatures) that a heat vector alone makes.  Superposition holds in this linearised model.
    std::vector<double> Response( const std::vector<double>& aQ, const SOLVE_OPTIONS& aOpt = SOLVE_OPTIONS() );

    /// The exposed face's temperature on the air side (the cell's centre less its half-cell drop).
    struct EXPOSED
    {
        int    cell, dir;
        double area, halfR;   ///< m2, the cell's half thickness over k over the area (K/W)
        double h = 0;         ///< current convection + radiation coefficient
        int    group;
    };

    const std::vector<EXPOSED>& Exposed() const { return m_exposed; }
    const std::vector<int>&     Index() const { return m_id; }

private:
    double airH( const EXPOSED& e, double aSurfC ) const;
    void   airParts( const EXPOSED& e, double aSurfC, double& aConv, double& aRad ) const;
    void   assemble( std::vector<double>& aDiag ) const;
    int    pcg( const std::vector<double>& aDiag, const std::vector<double>& b, std::vector<double>& x,
                const SOLVE_OPTIONS& aOpt, double& aRes ) const;

    const MODEL&         m;
    std::vector<int>     m_id;      ///< cell -> unknown, -1 when empty
    std::vector<int>     m_cell;    ///< unknown -> cell
    std::vector<int>     m_rs, m_ci;
    std::vector<double>  m_cv;      ///< off-diagonals (negative) and 0 at the diagonal slot
    std::vector<int>     m_diagAt;
    std::vector<double>  m_baseDiag;
    std::vector<EXPOSED> m_exposed;
    std::vector<double>  m_linkG;   ///< total conductance of each link incl. the cell's half
    bool                 m_frozen = false;
    mutable std::shared_ptr<AMG> m_amg;   ///< multigrid preconditioner, built at the first solve
};

/// Natural convection coefficient of air (W/m2K), laminar, for a hot face: facing up, facing down or vertical.
double NaturalH( double aRise, double aLength, int aFacing );   ///< aFacing +1 up, -1 down, 0 vertical
/// Forced convection, laminar flat plate, mean over aLength (W/m2K).
double ForcedH( double aSpeed, double aLength );
/// Linearised radiation coefficient (W/m2K).
double RadiationH( double aEmissivity, double aSurfC, double aAmbientC );

} // namespace FV
} // namespace ANALYSIS

#endif
