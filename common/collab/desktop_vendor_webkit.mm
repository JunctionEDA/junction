// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#import <WebKit/WebKit.h>

// wxWebView's script wrapper uses eval(), which the packaged page intentionally disallows.
void DesktopVendorReply( void* aBackend, const char* aScript )
{
    WKWebView* view = (__bridge WKWebView*) aBackend;
    [view evaluateJavaScript:[NSString stringWithUTF8String:aScript] completionHandler:nil];
}
