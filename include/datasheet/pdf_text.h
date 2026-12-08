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

#pragma once

#include <string>
#include <vector>

/**
 * The text of a PDF with where each word sits on its page: what the datasheet reader (datasheet_reader.h) needs to
 * find a pin table or a package's dimension table.  A small reader of its own (objects, cross-reference and object
 * streams, Flate/LZW/ASCII filters, the standard security handler with RC4 and AES-128, simple and composite fonts
 * with their ToUnicode maps, form XObjects), so the desktop and the wasm engine read a datasheet the same way and
 * without a PDF library.  Images are not read: a drawing that is only a picture has no text here.
 */
namespace DATASHEET
{

/// One word: glyphs on one baseline with no space or gap between them.  Page coordinates in points, origin at the
/// top left of the page as it is shown (its /Rotate applied), y down.  x0..x1 and top..bottom are the word's box;
/// y is its baseline (a horizontal word's y, a vertical word's x).
struct PDF_WORD
{
    double      x0 = 0, x1 = 0, top = 0, bottom = 0, y = 0;
    double      size = 0;      ///< the font size as drawn (points)
    int         dir = 0;       ///< 0 left to right; 1 bottom to top; 2 top to bottom; 3 upside down
    std::string text;          ///< UTF-8
};

struct PDF_PAGE
{
    double                width = 612, height = 792;
    std::vector<PDF_WORD> words;
};

struct PDF_TEXT
{
    std::vector<PDF_PAGE> pages;
    int                   pageCount = 0;     ///< pages in the file (more than `pages` when cut at maxPages)
    std::string           error;             ///< empty when the file was read
};

/// Reads the text of the PDF in `aBytes`, at most `aMaxPages` pages.
PDF_TEXT ReadPdfText( const std::string& aBytes, int aMaxPages = 400 );

} // namespace DATASHEET
