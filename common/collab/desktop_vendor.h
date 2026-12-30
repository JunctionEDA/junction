// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <collab/dialog_vendor_bom.h>

/// False if a web view with script messaging could not start. The caller opens the native fallback.
bool ShowDesktopVendorDialog( wxWindow* aParent, const VENDOR_HOST& aHost, bool aLibraries,
                              const wxString& aServer, const wxString& aToken );
