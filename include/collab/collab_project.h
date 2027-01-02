/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your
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

#pragma once

#include <map>
#include <functional>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include <kicommon.h>
#include <nlohmann/json.hpp>
#include <wx/string.h>

class wxWindow;

/**
 * Project-level collaboration plumbing shared by the editors: packaging a
 * project for upload, and the REST sequences behind "Start Collaboration
 * Session" and "Join Shared Project". The Async helpers return to the owning
 * window's UI thread. The caller reports aError however it likes.
 */
namespace COLLAB_PROJECT
{

/// Run blocking project work on the session worker, delivering success (false on exception)
/// on the UI thread only while the requesting window still exists.
KICOMMON_API void RunAsync( wxWindow* aOwner, std::function<bool()> aWork,
                            std::function<void( bool )> aDone );

/// The local copy and its online binding at the start of a request. Recheck on the UI
/// thread before applying a reply, including when two boards share an online project.
struct KICOMMON_API LINK_SNAPSHOT
{
    explicit LINK_SNAPSHOT( const wxString& aProFile );
    bool Matches( const wxString& aProFile ) const;

    wxString proFile;
    wxString server;
    wxString projectId;
    wxString projectFile;
};

/// Zip the shareable files in aProjectPath (recursive); empty on failure.
KICOMMON_API std::string ZipProjectFiles( const wxString& aProjectPath );

/**
 * Upload aProjectPath as a new server project and mint an editor share link.
 *
 * @param aShareUrl is set to the share link URL on success.
 * @param aError is set to a translated message on failure.
 * @return the server project json, or std::nullopt on failure.
 */
KICOMMON_API std::optional<nlohmann::json> CreateAndShare( const wxString& aServer,
                                                           const wxString& aToken,
                                                           const wxString& aProjectPath,
                                                           const wxString& aProjectName,
                                                           wxString& aShareUrl,
                                                           wxString& aError );

/**
 * CreateAndShare() off the UI thread.
 *
 * Zipping and uploading take as long as the project is big and the network is slow, and
 * an unreachable server takes its whole timeout; done on the UI thread that froze the
 * window for all of it.  @p aDone runs back on the UI thread with the project (or
 * std::nullopt), the share link and the error message -- unless @p aOwner has been
 * destroyed in the meantime, in which case nothing runs.
 */
KICOMMON_API void CreateAndShareAsync(
        wxWindow* aOwner, const wxString& aServer, const wxString& aToken,
        const wxString& aProjectPath, const wxString& aProjectName,
        std::function<void( std::optional<nlohmann::json> aProject, const wxString& aShareUrl,
                            const wxString& aError )> aDone );

/**
 * Claim a share link and fetch the project it points at.
 *
 * @param aError is set to a translated message on failure.
 * @return the server project json, or std::nullopt on failure.
 */
KICOMMON_API std::optional<nlohmann::json> ClaimAndFetch( const wxString& aServer,
                                                          const wxString& aToken,
                                                          const wxString& aLinkToken,
                                                          wxString& aError );

/// As CreateAndShareAsync, but for joining from an invite.
KICOMMON_API void ClaimAndFetchAsync(
        wxWindow* aOwner, const wxString& aServer, const wxString& aToken,
        const wxString& aLinkToken,
        std::function<void( std::optional<nlohmann::json>, const wxString& )> aDone );

/// Fetch a linked project, establishing its board scope before reconciling renames.
KICOMMON_API void FetchForRejoinAsync(
        wxWindow* aOwner, const wxString& aProFile, const wxString& aServer,
        const wxString& aProjectId, const wxString& aToken,
        std::function<void( const std::optional<nlohmann::json>& )> aDone );

/// "https://host/j/TOKEN", "kicad-collab://join/TOKEN" or a bare token -> TOKEN
/// (empty if unparseable).
KICOMMON_API wxString ParseLinkToken( const wxString& aInput );

/**
 * Download a server project's archive and extract it under aTargetDir (created if
 * needed).  Entry paths are sanitized; collab-manifest.json is kept beside the
 * files.  On success the local link file is written so editors auto-rejoin.
 *
 * @param aProjectFile selects a .kicad_pro by its path from the archive root.
 * @param aProFile is set to the extracted .kicad_pro path (empty if the project
 *                 has none).
 * @param aError is set to a translated message on failure.
 */
KICOMMON_API bool DownloadAndExtract( const wxString& aServer, const wxString& aToken,
                                      const wxString& aProjectId, const wxString& aProjectName,
                                      const wxString& aTargetDir, wxString& aProFile,
                                      wxString& aError,
                                      const wxString& aProjectFile = wxEmptyString );

/**
 * Create the project-local footprint library folders the project's fp-lib-table names
 * (${KIPRJMOD}/<name>.pretty) when they are missing.  An online project stores files, not
 * folders, so a library with no footprints in it does not come down with the project; the
 * table row then failed with "Footprint library ... not found" on every open.  An empty
 * library folder is a valid, empty library.  Only folders inside aProjectPath are created.
 *
 * @return the project libraries that hold no footprint, as library nickname to folder: the
 *         ones a board's own footprints can be written back into.
 */
KICOMMON_API std::map<wxString, wxString> EnsureLibraryFolders( const wxString& aProjectPath );

/**
 * Remember that the local project at aProjectPath is a copy of server project
 * aProjectId, so the editors can rejoin the live session automatically the next
 * time it is opened.  Written to <project>.collab/link.json.
 */
KICOMMON_API void WriteLocalLink( const wxString& aProjectPath, const wxString& aProjectName,
                                  const wxString& aServer, const wxString& aProjectId );

/// Project files from a listing row or a full document list, in archive-relative POSIX form.
KICOMMON_API std::vector<wxString> ProjectFiles( const nlohmann::json& aProject );

/// Path shown after the online name. Collapse only an unambiguous final folder/name pair.
KICOMMON_API wxString BoardLabel( const wxString& aFile, const std::vector<wxString>& aFiles );

/// Find the selected file in a downloaded tree, including old copies with just one linked file.
KICOMMON_API wxString BoardCopy( const wxString& aRecorded, const wxString& aProjectFile,
                                const std::vector<wxString>& aFiles );

/// Link a verified local copy without replacing files or re-seeding a previous merge base.
KICOMMON_API bool LinkBoard( const wxString& aProFile, const wxString& aServer,
                             const wxString& aProjectId, const wxString& aProjectFile,
                             const std::vector<wxString>& aFiles );

enum class LINK_REASON
{
    REJOIN,  ///< Only refresh an existing link to this project.
    JOIN,    ///< Explicit join after ConfirmRelink().
    PUBLISH  ///< A new upload rooted at this project's folder.
};

/// Resolve the project's board before matching documents. An ambiguous old link must
/// be opened from its own row in Online Projects instead of guessing by sheet name.
KICOMMON_API bool BindProject( const wxString& aProFile, const wxString& aServer,
                               const nlohmann::json& aProject, LINK_REASON aReason );

/// Read once for a batch of document lookups. The remote path includes the board folder.
struct KICOMMON_API BOARD_SCOPE
{
    wxString              file;
    wxString              prefix;
    std::vector<wxString> projects;

    wxString Local( const wxString& aRemote ) const;
};

KICOMMON_API BOARD_SCOPE BoardScope( const wxString& aPath, const wxString& aName );

/// POSIX directory of the current board in its online project. Empty for the project root.
KICOMMON_API wxString RemoteDirectory( const wxString& aProjectPath, const wxString& aProjectName );

/// Translate a path between the local project directory and the online archive. An empty
/// result means an invalid relative path or a file belonging to another board.
KICOMMON_API wxString RemotePath( const wxString& aProjectPath, const wxString& aProjectName,
                                 const wxString& aLocalRelPath );
KICOMMON_API wxString LocalPath( const wxString& aProjectPath, const wxString& aProjectName,
                                const wxString& aRemoteRelPath );

/**
 * Keep what an editor needs of the server's description of a project (its id, its owner
 * and which document each file is) beside the local copy, in
 * <project>.collab/project.json.  With it a copy opened without a connection can still
 * start its session: edits queue, and go out when the server is reached.
 */
KICOMMON_API void WriteCachedProject( const wxString& aProjectPath, const wxString& aProjectName,
                                      const nlohmann::json& aProject );

/// The description kept by WriteCachedProject for @p aProjectId, or nothing.
KICOMMON_API std::optional<nlohmann::json> ReadCachedProject( const wxString& aProjectPath,
                                                              const wxString& aProjectName,
                                                              const wxString& aProjectId );

/// The server project id recorded beside the local project, or empty.  aServer
/// receives the recorded server URL.
/**
 * Remember where a cloud project's local copy lives, so a later open can reuse
 * it instead of downloading again.  Stored in collab-local-copies.json in the
 * user settings directory.
 */
KICOMMON_API void RecordLocalCopy( const wxString& aProjectId, const wxString& aProFile );

/// Explicit-registry-directory variants, for tests.
KICOMMON_API void RecordLocalCopyIn( const wxString& aRegistryDir, const wxString& aProjectId,
                                     const wxString& aProFile );
KICOMMON_API wxString FindLocalCopyIn( const wxString& aRegistryDir,
                                       const wxString& aProjectId );

/**
 * The recorded .kicad_pro path for a cloud project, or empty when none is
 * recorded, the file is gone, or the directory's link.json no longer matches
 * the project id (the copy was moved or repurposed).
 */
KICOMMON_API wxString FindLocalCopy( const wxString& aProjectId );

KICOMMON_API wxString ReadLocalLink( const wxString& aProjectPath, const wxString& aProjectName,
                                     wxString& aServer );

/**
 * Break the pairing between a local project and its online copy: removes
 * <project>.collab (link, sync bases, journals) and the registry entry, so the
 * folder is a plain local project again.  The online project is untouched.
 */
KICOMMON_API void UnlinkLocalProject( const wxString& aProjectPath,
                                      const wxString& aProjectName );

/// Drop the registry entry mapping aProjectId to a local copy.
KICOMMON_API void ForgetLocalCopy( const wxString& aProjectId );

/// True when <project>.collab/link.json names an online project.
KICOMMON_API bool IsLinked( const wxString& aProjectPath, const wxString& aProjectName );

/**
 * Before pointing a folder at online project @p aNewProjectId: when it is already linked to a
 * different one, ask the user (a folder syncs with one project; re-pointing it silently split
 * one project's edits across two).  True when the link may be written.
 */
KICOMMON_API bool ConfirmRelink( wxWindow* aParent, const wxString& aProjectPath,
                                 const wxString& aProjectName, const wxString& aNewProjectId );
KICOMMON_API void ForgetLocalCopyIn( const wxString& aRegistryDir, const wxString& aProjectId );

/**
 * Sync bases.  A base is a document (project-relative path, forward slashes)
 * as it was the last time this copy matched the online project: the third
 * side of the three-way merge that reconciles edits made while offline with
 * what happened online meanwhile.  Kept under <project>.collab/base/.
 */
KICOMMON_API void        WriteSyncBase( const wxString& aProjectPath, const wxString& aProjectName,
                                        const wxString& aRelPath, const std::string& aText );
KICOMMON_API std::string ReadSyncBase( const wxString& aProjectPath, const wxString& aProjectName,
                                       const wxString& aRelPath );

/// Where the base of aRelPath lives on disk (<project>.collab/base/<aRelPath>), or empty for
/// a path that climbs out of the project.
KICOMMON_API wxString SyncBasePath( const wxString& aProjectPath, const wxString& aProjectName,
                                    const wxString& aRelPath );

/// Copy the document on disk at aRelPath into its base (after a save while in sync).
KICOMMON_API void RefreshSyncBaseFromDisk( const wxString& aProjectPath,
                                           const wxString& aProjectName,
                                           const wxString& aRelPath );

/// Record the exact project, board and schematic files after a fresh download.
/// An upload takes its bases directly from the archive to preserve later edits.
KICOMMON_API void SeedSyncBases( const wxString& aProjectPath, const wxString& aProjectName );

/**
 * Files of the local copy that were renamed on disk since it last matched the online
 * project: (old project-relative path, new one) for each project file, schematic and board
 * the online project lists (aDocs: [ { path, docType, ... } ]) that is gone from the folder
 * while a file of the same kind the project does not list has appeared. Only an exact
 * match to the previous sync base, unique in both directions, qualifies.
 */
KICOMMON_API std::vector<std::pair<wxString, wxString>>
FindLocalRenames( const wxString& aProjectPath, const wxString& aProjectName,
                  const nlohmann::json& aDocs );

/**
 * Tell the server about the renames FindLocalRenames() sees, so each online document keeps
 * its history under the new name instead of the editors finding "no matching document".
 * On success aProject's document paths (the GET /api/projects/{id} answer) and the sync
 * bases are updated to match.  Synchronous; call it off the UI thread.
 *
 * @return true if anything was renamed.
 */
KICOMMON_API bool ReconcileLocalRenames( const wxString& aServer, const wxString& aToken,
                                         const wxString& aProjectPath,
                                         const wxString& aProjectName,
                                         nlohmann::json& aProject );

} // namespace COLLAB_PROJECT
