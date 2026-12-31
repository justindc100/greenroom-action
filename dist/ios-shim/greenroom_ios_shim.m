// Greenroom In-Process iOS Simulator Inspection Shim
//
// Injected into an iOS Simulator debug .app via:
//   SIMCTL_CHILD_DYLD_INSERT_LIBRARIES=/path/to/libgreenroom_ios_shim.dylib
//   SIMCTL_CHILD_GREENROOM_SHIM_PORT=19384
//
// Eliminates XCTest compilation (prepare ios-runner ~60-90s) and out-of-process
// XCTest Accessibility IPC stalls (RUNNER_BUSY 30s watchdogs), serving live
// semantic snapshots, screenshots, and native touch/type/scroll actions over
// loopback HTTP in milliseconds for both SwiftUI and React Native / Expo apps.

#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <sys/socket.h>
#import <netinet/in.h>
#import <arpa/inet.h>
#import <unistd.h>

static NSMutableDictionary<NSString *, id> *gRefMap = nil;
static NSMutableDictionary<NSString *, NSValue *> *gRectMap = nil;

// Enable in-process UIKit & SwiftUI accessibility tree materialization so
// SwiftUI HostingViews populate AccessibilityNode children without XCTest.
static void gr_enableAccessibilityInProcess(void) {
    void *ax = dlopen("/usr/lib/libAccessibility.dylib", RTLD_LAZY);
    if (ax) {
        typedef void (*SetBoolFn)(Boolean);
        SetBoolFn setAppAcc = (SetBoolFn)dlsym(ax, "_AXSApplicationAccessibilitySetEnabled");
        SetBoolFn setAuto = (SetBoolFn)dlsym(ax, "_AXSSetAutomationEnabled");
        if (setAppAcc) setAppAcc(true);
        if (setAuto) setAuto(true);
    }
    // Load UIAccessibility runtime so SwiftUI / UIKit attach AX containers immediately.
    dlopen("/System/Library/PrivateFrameworks/UIAccessibility.framework/UIAccessibility", RTLD_LAZY);
    dlopen("/System/Library/PrivateFrameworks/AccessibilityUtilities.framework/AccessibilityUtilities", RTLD_LAZY);
}

static UIWindow *gr_activeWindow(void) {
    UIWindow *best = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        for (UIWindow *w in ws.windows) {
            if (w.hidden || w.alpha <= 0.01) continue;
            if (w.isKeyWindow) return w;
            best = w;
        }
    }
    return best;
}

static NSString *gr_roleForObject(id obj) {
    if ([obj isKindOfClass:[UISwitch class]]) return @"switch";
    if ([obj isKindOfClass:[UITextField class]]) {
        UITextField *tf = (UITextField *)obj;
        return tf.secureTextEntry ? @"secure-text-field" : @"text-field";
    }
    if ([obj isKindOfClass:[UITextView class]]) {
        UITextView *tv = (UITextView *)obj;
        return tv.isEditable ? @"text-field" : @"text";
    }
    if ([obj isKindOfClass:[UISlider class]]) return @"slider";
    if ([obj isKindOfClass:[UIButton class]]) return @"button";
    if ([obj isKindOfClass:[UIScrollView class]]) return @"scroll-view";
    if ([obj isKindOfClass:[UILabel class]]) return @"text";
    if ([obj isKindOfClass:[UIImageView class]]) return @"image";

    UIAccessibilityTraits traits = UIAccessibilityTraitNone;
    if ([obj respondsToSelector:@selector(accessibilityTraits)]) {
        traits = [obj accessibilityTraits];
    }
    if (traits & UIAccessibilityTraitLink) return @"link";
    if (traits & UIAccessibilityTraitButton) return @"button";
    if (traits & UIAccessibilityTraitSearchField) return @"search-field";
    if (traits & UIAccessibilityTraitAdjustable) return @"slider";
    if (traits & UIAccessibilityTraitHeader) return @"heading";
    if (traits & UIAccessibilityTraitStaticText) return @"text";
    if (traits & UIAccessibilityTraitImage) return @"image";
    if ([obj isKindOfClass:[UIControl class]]) return @"button";

    // React Native Fabric Pressables often declare accessibilityValue="radio button" or role="button"
    if ([obj respondsToSelector:@selector(accessibilityValue)]) {
        NSString *v = [obj accessibilityValue];
        if ([v isKindOfClass:[NSString class]] && ([v rangeOfString:@"button" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
            return @"button";
        }
    }
    return @"other";
}

static NSString *gr_cleanString(NSString *s) {
    if (!s || ![s isKindOfClass:[NSString class]]) return @"";
    NSString *trimmed = [s stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length > 240) trimmed = [trimmed substringToIndex:240];
    return trimmed;
}

static NSString *gr_labelForObject(id obj) {
    NSString *aLabel = nil;
    if ([obj respondsToSelector:@selector(accessibilityLabel)]) {
        aLabel = gr_cleanString([obj accessibilityLabel]);
    }
    if (aLabel.length > 0) return aLabel;

    if ([obj isKindOfClass:[UILabel class]]) {
        NSString *t = gr_cleanString(((UILabel *)obj).text);
        if (t.length > 0) return t;
    }
    if ([obj isKindOfClass:[UIButton class]]) {
        NSString *t = gr_cleanString(((UIButton *)obj).currentTitle);
        if (t.length > 0) return t;
    }
    if ([obj isKindOfClass:[UITextField class]]) {
        UITextField *tf = (UITextField *)obj;
        NSString *p = gr_cleanString(tf.placeholder);
        if (p.length > 0) return p;
    }
    if ([obj isKindOfClass:[UITextView class]]) {
        NSString *t = gr_cleanString(((UITextView *)obj).text);
        if (t.length > 0) return t;
    }
    if ([obj respondsToSelector:@selector(accessibilityIdentifier)]) {
        NSString *aid = gr_cleanString([obj accessibilityIdentifier]);
        if (aid.length > 0) return aid;
    }
    return @"";
}

static NSString *gr_valueForObject(id obj) {
    if ([obj isKindOfClass:[UISwitch class]]) {
        return ((UISwitch *)obj).isOn ? @"1" : @"0";
    }
    if ([obj isKindOfClass:[UITextField class]]) {
        UITextField *tf = (UITextField *)obj;
        if (tf.secureTextEntry) return nil;
        NSString *t = gr_cleanString(tf.text);
        return t.length > 0 ? t : nil;
    }
    if ([obj respondsToSelector:@selector(accessibilityValue)]) {
        NSString *v = gr_cleanString([obj accessibilityValue]);
        if (v.length > 0) return v;
    }
    return nil;
}

static CGRect gr_frameForObject(id obj, UIWindow *window) {
    if ([obj isKindOfClass:[UIView class]]) {
        UIView *v = (UIView *)obj;
        if (v.window) return [v convertRect:v.bounds toView:v.window];
        return [v convertRect:v.bounds toView:window];
    }
    if ([obj respondsToSelector:@selector(accessibilityFrame)]) {
        CGRect f = [obj accessibilityFrame];
        if (!CGRectIsEmpty(f)) return f;
    }
    return CGRectZero;
}

static BOOL gr_isVisibleInScreen(CGRect r, CGRect screenBounds) {
    if (CGRectIsEmpty(r) || CGRectIsNull(r) || CGRectIsInfinite(r)) return NO;
    if (r.size.width < 1.0 || r.size.height < 1.0) return NO;
    CGRect inter = CGRectIntersection(r, screenBounds);
    return !CGRectIsNull(inter) && inter.size.width >= 2.0 && inter.size.height >= 2.0;
}

static BOOL gr_hasActiveTransition(UIViewController *vc) {
    if (!vc) return NO;
    if (vc.isBeingPresented || vc.isBeingDismissed) return YES;
    if (vc.isMovingToParentViewController || vc.isMovingFromParentViewController) return YES;
    if (vc.transitionCoordinator != nil && vc.transitionCoordinator.isAnimated) return YES;
    if (vc.presentedViewController && gr_hasActiveTransition(vc.presentedViewController)) return YES;
    for (UIViewController *child in vc.childViewControllers) {
        if (gr_hasActiveTransition(child)) return YES;
    }
    return NO;
}

// Wait for UIKit transitions to finish WITHOUT holding dispatch_get_main_queue().
// Calling NSRunLoop runUntilDate: inside dispatch_sync(main_queue) deadlocks the
// serial main queue so transition completion blocks and SwiftUI @MainActor state
// updates cannot run until the timeout expires. Polling briefly from the shim's
// background HTTP thread lets the main queue drain freely between 25ms checks.
static void gr_waitForTransitionsOffMainQueue(double maxSec) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:maxSec];
    BOOL waited = NO;
    for (;;) {
        __block BOOL transitioning = NO;
        dispatch_sync(dispatch_get_main_queue(), ^{
            for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
                if (![scene isKindOfClass:[UIWindowScene class]]) continue;
                for (UIWindow *w in ((UIWindowScene *)scene).windows) {
                    if (w.hidden || w.alpha <= 0.01) continue;
                    if (w.rootViewController && gr_hasActiveTransition(w.rootViewController)) {
                        transitioning = YES;
                        break;
                    }
                }
                if (transitioning) break;
            }
        });
        if (!transitioning || [deadline timeIntervalSinceNow] <= 0) break;
        waited = YES;
        usleep(25000);
    }
    if (waited) {
        // Give post-transition SwiftUI @MainActor / UIKit completion blocks a beat to commit.
        usleep(50000);
    }
}

static BOOL gr_isOccludedViewControllerView(UIView *v) {
    if (!v || !v.window) return NO;
    CGRect wf = [v convertRect:v.bounds toView:v.window];
    CGRect sb = v.window.bounds;
    // Outgoing full-width view sliding off-screen during a push/pop parallax animation
    // (e.g. UINavigationController outgoing view at x = -0.3 * width).
    if (wf.size.width >= sb.size.width * 0.85 && (wf.origin.x <= -16.0 || wf.origin.x >= sb.size.width - 16.0)) {
        return YES;
    }
    UIResponder *nr = v.nextResponder;
    if (![nr isKindOfClass:[UIViewController class]]) return NO;
    UIViewController *vc = (UIViewController *)nr;
    if (vc.view != v) return NO;
    // If a settled full-screen modal is currently covering this VC, skip background content.
    // Never treat a dismissing or mid-presentation modal as occluding the root VC.
    UIViewController *pres = vc.presentedViewController;
    if (pres && !pres.isBeingDismissed && !pres.isBeingPresented
        && pres.view.window == v.window && !pres.view.hidden && pres.view.alpha > 0.01) {
        if (pres.modalPresentationStyle == UIModalPresentationFullScreen
            || pres.modalPresentationStyle == UIModalPresentationOverFullScreen) {
            CGRect pf = [pres.view convertRect:pres.view.bounds toView:v.window];
            if (fabs(pf.origin.y) < 16.0 && fabs(pf.origin.x) < 16.0 && pf.size.height >= sb.size.height * 0.85) {
                return YES;
            }
        }
    }
    // Skip non-top view controllers inside a UINavigationController / SwiftUI NavigationStack
    // (including outgoing screens still attached inside UINavigationTransitionView).
    UINavigationController *nav = vc.navigationController;
    if (nav && nav.topViewController && nav.topViewController != vc) {
        return YES;
    }
    // Skip non-selected tabs inside a UITabBarController / SwiftUI TabView.
    UITabBarController *tab = vc.tabBarController;
    if (tab && tab.selectedViewController && tab.selectedViewController != vc && vc.parentViewController == tab) {
        return YES;
    }
    return NO;
}

static BOOL gr_isSystemBarObject(id obj) {
    if (!obj) return NO;
    if ([obj isKindOfClass:[UINavigationBar class]]
        || [obj isKindOfClass:[UITabBar class]]
        || [obj isKindOfClass:[UIToolbar class]]) return YES;
    NSString *cls = NSStringFromClass([obj class]);
    if (cls && ([cls rangeOfString:@"NavigationBar"].location != NSNotFound
                || [cls rangeOfString:@"TabBar"].location != NSNotFound
                || [cls rangeOfString:@"ButtonBar"].location != NSNotFound
                || [cls rangeOfString:@"BarButton"].location != NSNotFound)) {
        return YES;
    }
    return NO;
}

static BOOL gr_isInsideSystemBar(id obj) {
    id cur = obj;
    for (int hop = 0; hop < 32 && cur; hop += 1) {
        if (gr_isSystemBarObject(cur)) return YES;
        if ([cur isKindOfClass:[UIView class]]) {
            cur = ((UIView *)cur).superview;
        } else if ([cur respondsToSelector:@selector(accessibilityContainer)]) {
            id parent = [cur accessibilityContainer];
            if (parent == cur) break;
            cur = parent;
        } else {
            break;
        }
    }
    return NO;
}

static BOOL gr_isInsideScrollableScrollView(id obj) {
    id cur = obj;
    for (int hop = 0; hop < 32 && cur; hop += 1) {
        if ([cur isKindOfClass:[UIScrollView class]]) {
            UIScrollView *sv = (UIScrollView *)cur;
            CGFloat visibleH = sv.bounds.size.height - sv.adjustedContentInset.top - sv.adjustedContentInset.bottom;
            if (sv.scrollEnabled && sv.contentSize.height > visibleH + 10.0) {
                return YES;
            }
        }
        if ([cur isKindOfClass:[UIView class]]) {
            cur = ((UIView *)cur).superview;
        } else if ([cur respondsToSelector:@selector(accessibilityContainer)]) {
            id parent = [cur accessibilityContainer];
            if (parent == cur) break;
            cur = parent;
        } else {
            break;
        }
    }
    return NO;
}

static UITabBar *gr_findAncestorTabBar(id obj) {
    id cur = obj;
    for (int hop = 0; hop < 24 && cur; hop += 1) {
        if ([cur isKindOfClass:[UITabBar class]]) return (UITabBar *)cur;
        if ([cur isKindOfClass:[UIView class]]) {
            cur = ((UIView *)cur).superview;
        } else if ([cur respondsToSelector:@selector(accessibilityContainer)]) {
            id parent = [cur accessibilityContainer];
            if (parent == cur) break;
            cur = parent;
        } else {
            break;
        }
    }
    return nil;
}

static UITabBarController *gr_findTabBarController(UIView *view, UIWindow *window) {
    for (UIResponder *r = view; r != nil; r = r.nextResponder) {
        if ([r isKindOfClass:[UITabBarController class]]) return (UITabBarController *)r;
    }
    // Walk root VC tree as fallback for SwiftUI TabView wrappers.
    NSMutableArray<UIViewController *> *queue = [NSMutableArray array];
    if (window.rootViewController) [queue addObject:window.rootViewController];
    while (queue.count > 0) {
        UIViewController *vc = queue.firstObject;
        [queue removeObjectAtIndex:0];
        if ([vc isKindOfClass:[UITabBarController class]]) return (UITabBarController *)vc;
        if (vc.presentedViewController) [queue addObject:vc.presentedViewController];
        for (UIViewController *child in vc.childViewControllers) [queue addObject:child];
    }
    return nil;
}

static BOOL gr_isAncestorIndex(NSInteger ancestor, NSInteger descendant, NSDictionary<NSNumber *, NSNumber *> *parentMap) {
    NSNumber *cur = parentMap[@(descendant)];
    int guard = 0;
    while (cur && guard++ < 64) {
        if ([cur integerValue] == ancestor) return YES;
        cur = parentMap[cur];
    }
    return NO;
}

static void gr_collectNodes(id obj,
                            UIWindow *window,
                            CGRect screenBounds,
                            NSInteger parentIndex,
                            NSMutableArray<NSDictionary *> *outNodes,
                            NSMutableSet<NSValue *> *visited,
                            NSMutableSet<NSString *> *dedupeKeys,
                            NSInteger depth) {
    if (!obj || depth > 48 || outNodes.count >= 250) return;
    NSValue *ptr = [NSValue valueWithPointer:(__bridge const void *)obj];
    if ([visited containsObject:ptr]) return;
    [visited addObject:ptr];

    if ([obj isKindOfClass:[UIView class]]) {
        UIView *v = (UIView *)obj;
        if (v.hidden || v.alpha <= 0.01) return;
        if ([v accessibilityElementsHidden]) return;
        if (gr_isOccludedViewControllerView(v)) return;
    }

    CGRect frame = gr_frameForObject(obj, window);
    NSString *role = gr_roleForObject(obj);
    NSString *label = gr_labelForObject(obj);
    NSString *value = gr_valueForObject(obj);
    BOOL isAccElem = [obj respondsToSelector:@selector(isAccessibilityElement)] ? [obj isAccessibilityElement] : NO;
    UIAccessibilityTraits traits = [obj respondsToSelector:@selector(accessibilityTraits)] ? [obj accessibilityTraits] : UIAccessibilityTraitNone;
    BOOL selected = (traits & UIAccessibilityTraitSelected) != 0;
    BOOL enabled = (traits & UIAccessibilityTraitNotEnabled) == 0;
    if ([obj isKindOfClass:[UIControl class]]) {
        enabled = enabled && ((UIControl *)obj).isEnabled;
    }

    BOOL isInteractive = [obj isKindOfClass:[UIControl class]]
        || [obj isKindOfClass:[UITextView class]]
        || [role isEqualToString:@"button"]
        || (traits & (UIAccessibilityTraitButton | UIAccessibilityTraitLink | UIAccessibilityTraitSearchField | UIAccessibilityTraitAdjustable)) != 0;
    BOOL isScroll = [obj isKindOfClass:[UIScrollView class]];
    BOOL shouldEmit = gr_isVisibleInScreen(frame, screenBounds)
        && (isAccElem || isInteractive || isScroll || label.length > 0);

    if (shouldEmit && [role isEqualToString:@"other"] && label.length == 0 && !isAccElem && !isInteractive) {
        shouldEmit = NO;
    }

    // Dedupe shadow wrapper pairs (common in React Native Fabric where both
    // the paragraph wrapper and inner accessibility object carry the same label & frame).
    if (shouldEmit && label.length > 0) {
        NSString *dk = [NSString stringWithFormat:@"%@|%@|%.0f|%.0f", role, label, round(frame.origin.x), round(frame.origin.y)];
        if ([dedupeKeys containsObject:dk]) shouldEmit = NO;
        else [dedupeKeys addObject:dk];
    }

    NSInteger myIndex = parentIndex;
    if (shouldEmit) {
        myIndex = (NSInteger)outNodes.count + 1;
        NSString *ref = [NSString stringWithFormat:@"e%ld", (long)myIndex];
        gRefMap[[@"@" stringByAppendingString:ref]] = obj;
        gRectMap[[@"@" stringByAppendingString:ref]] = [NSValue valueWithCGRect:frame];
        NSMutableDictionary *entry = [NSMutableDictionary dictionaryWithDictionary:@{
            @"index": @(myIndex),
            @"ref": ref,
            @"type": role,
            @"label": label,
            @"selected": @(selected),
            @"enabled": @(enabled),
            @"rect": @{
                @"x": @(round(frame.origin.x * 10.0) / 10.0),
                @"y": @(round(frame.origin.y * 10.0) / 10.0),
                @"width": @(round(frame.size.width * 10.0) / 10.0),
                @"height": @(round(frame.size.height * 10.0) / 10.0),
            }
        }];
        if (parentIndex > 0) entry[@"parentIndex"] = @(parentIndex);
        if (value) entry[@"value"] = value;
        if ([obj respondsToSelector:@selector(accessibilityIdentifier)]) {
            NSString *aid = gr_cleanString([obj accessibilityIdentifier]);
            if (aid.length > 0) entry[@"identifier"] = aid;
        }
        [outNodes addObject:entry];
    }

    // Walk accessibility children via all UIKit/SwiftUI container protocols:
    // 1. accessibilityElements
    // 2. accessibilityElementCount + accessibilityElementAtIndex:
    // 3. private _accessibilityUnignoredDescendant / _accessibilitySubviews (SwiftUI)
    NSMutableArray *accChildren = [NSMutableArray array];
    if ([obj respondsToSelector:@selector(accessibilityElements)]) {
        NSArray *direct = [obj accessibilityElements];
        if ([direct isKindOfClass:[NSArray class]] && direct.count > 0) {
            [accChildren addObjectsFromArray:direct];
        }
    }
    if (accChildren.count == 0
        && [obj respondsToSelector:@selector(accessibilityElementCount)]
        && [obj respondsToSelector:@selector(accessibilityElementAtIndex:)]) {
        NSInteger count = [obj accessibilityElementCount];
        if (count > 0 && count != NSNotFound && count < 1000) {
            for (NSInteger i = 0; i < count; i += 1) {
                id elem = [obj accessibilityElementAtIndex:i];
                if (elem) [accChildren addObject:elem];
            }
        }
    }
    SEL axSubSel = NSSelectorFromString(@"_accessibilitySubviews");
    if (accChildren.count == 0 && [obj respondsToSelector:axSubSel]) {
        id res = ((id (*)(id, SEL))objc_msgSend)(obj, axSubSel);
        if ([res isKindOfClass:[NSArray class]]) [accChildren addObjectsFromArray:(NSArray *)res];
    }

    for (id child in accChildren) {
        gr_collectNodes(child, window, screenBounds, myIndex, outNodes, visited, dedupeKeys, depth + 1);
    }

    if ([obj isKindOfClass:[UIView class]]) {
        UIView *v = (UIView *)obj;
        if (isAccElem && ([v isKindOfClass:[UILabel class]] || [v isKindOfClass:[UIButton class]] || [v isKindOfClass:[UISwitch class]] || [v isKindOfClass:[UITextField class]])) {
            return;
        }
        for (UIView *sub in v.subviews) {
            gr_collectNodes(sub, window, screenBounds, myIndex, outNodes, visited, dedupeKeys, depth + 1);
        }
    }
}

static void gr_collectTruncatedLabels(UIView *view, UIWindow *window, CGRect screenBounds, NSMutableArray<NSDictionary *> *anomalies, int depth) {
    if (!view || depth > 28 || anomalies.count >= 25) return;
    if (view.hidden || view.alpha <= 0.01) return;
    if ([view isKindOfClass:[UILabel class]]) {
        UILabel *lbl = (UILabel *)view;
        NSString *text = gr_cleanString(lbl.text);
        if (text.length > 3 && lbl.numberOfLines == 1 && lbl.bounds.size.width > 12.0) {
            CGRect frame = [lbl convertRect:lbl.bounds toView:window];
            if (gr_isVisibleInScreen(frame, screenBounds)) {
                CGSize intrinsic = lbl.intrinsicContentSize;
                if (intrinsic.width > lbl.bounds.size.width + 6.0 && lbl.bounds.size.width < screenBounds.size.width) {
                    [anomalies addObject:@{
                        @"code": @"text_truncation",
                        @"severity": @"P2",
                        @"category": @"visual",
                        @"location": @"UILabel",
                        @"detail": [NSString stringWithFormat:@"Label \"%@\" truncates horizontally (needed %.0fpt > rendered %.0fpt).", text.length > 60 ? [text substringToIndex:60] : text, intrinsic.width, lbl.bounds.size.width],
                    }];
                }
            }
        }
        return;
    }
    for (UIView *sub in view.subviews) {
        gr_collectTruncatedLabels(sub, window, screenBounds, anomalies, depth + 1);
    }
}

static NSDictionary *gr_buildSnapshot(void) {
    UIWindow *window = gr_activeWindow();

    NSDate *start = [NSDate date];
    gRefMap = [NSMutableDictionary dictionary];
    gRectMap = [NSMutableDictionary dictionary];
    NSMutableArray<NSDictionary *> *nodes = [NSMutableArray array];
    NSMutableArray<NSDictionary *> *anomalies = [NSMutableArray array];
    NSMutableSet<NSValue *> *visited = [NSMutableSet set];
    NSMutableSet<NSString *> *dedupeKeys = [NSMutableSet set];

    CGRect screenBounds = window ? window.bounds : UIScreen.mainScreen.bounds;
    UIEdgeInsets safeInsets = window ? window.safeAreaInsets : UIEdgeInsetsZero;

    NSString *bundleId = NSBundle.mainBundle.bundleIdentifier ?: @"unknown";
    NSString *appName = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleDisplayName"]
        ?: [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleName"]
        ?: bundleId;

    [nodes addObject:@{
        @"index": @(1),
        @"ref": @"e1",
        @"type": @"application",
        @"label": appName,
        @"selected": @NO,
        @"enabled": @YES,
        @"rect": @{
            @"x": @(0), @"y": @(0),
            @"width": @(round(screenBounds.size.width * 10.0) / 10.0),
            @"height": @(round(screenBounds.size.height * 10.0) / 10.0),
        }
    }];
    if (window) {
        gRefMap[@"@e1"] = window;
        gRectMap[@"@e1"] = [NSValue valueWithCGRect:screenBounds];
        gr_collectNodes(window, window, screenBounds, 1, nodes, visited, dedupeKeys, 0);
        gr_collectTruncatedLabels(window, window, screenBounds, anomalies, 0);
    }

    // Continuous $0 in-process UIKit/SwiftUI geometry bug sweep (<1 ms):
    // SafeArea/notch collisions, horizontal offscreen clipping, sub-HIG touch
    // targets, and overlapping interactive controls.
    NSMutableArray<NSDictionary *> *interactiveNodes = [NSMutableArray array];
    NSSet<NSString *> *interactiveRoles = [NSSet setWithArray:@[@"button", @"link", @"switch", @"text-field", @"search-field", @"secure-text-field", @"slider", @"tab"]];
    for (NSDictionary *node in nodes) {
        if ([node[@"index"] integerValue] == 1) continue;
        NSString *role = node[@"type"] ?: @"";
        NSString *label = node[@"label"] ?: @"";
        NSDictionary *r = node[@"rect"];
        if (![r isKindOfClass:[NSDictionary class]]) continue;
        CGFloat x = [r[@"x"] doubleValue];
        CGFloat y = [r[@"y"] doubleValue];
        CGFloat w = [r[@"width"] doubleValue];
        CGFloat h = [r[@"height"] doubleValue];
        BOOL isInteractive = [interactiveRoles containsObject:role];
        BOOL isTextOrInteractive = isInteractive || [role isEqualToString:@"text"] || [role isEqualToString:@"heading"];

        // SafeArea / notch / Dynamic Island collision (e.g. header pushed under top bezel).
        if (isTextOrInteractive && label.length > 0 && safeInsets.top >= 40.0
            && y >= 0.0 && y < safeInsets.top - 10.0 && h > 4.0 && h < 110.0 && w < screenBounds.size.width * 0.96) {
            [anomalies addObject:@{
                @"code": @"safe_area_collision",
                @"severity": @"P2",
                @"category": @"visual",
                @"ref": [@"@" stringByAppendingString:(node[@"ref"] ?: @"")],
                @"detail": [NSString stringWithFormat:@"%@ \"%@\" starts at y=%.0fpt inside top safe area (%.0fpt).", role, label.length > 50 ? [label substringToIndex:50] : label, y, safeInsets.top],
            }];
        }
        // Horizontal offscreen clip for visible interactive controls or headings.
        if (isInteractive && label.length > 0 && w >= 12.0 && h >= 12.0 && (x < -4.0 || (x + w) > screenBounds.size.width + 4.0)) {
            [anomalies addObject:@{
                @"code": @"offscreen_clip",
                @"severity": @"P2",
                @"category": @"visual",
                @"ref": [@"@" stringByAppendingString:(node[@"ref"] ?: @"")],
                @"detail": [NSString stringWithFormat:@"Interactive %@ \"%@\" clips horizontally past screen bounds (x=%.0f..%.0f vs width=%.0f).", role, label.length > 50 ? [label substringToIndex:50] : label, x, x + w, screenBounds.size.width],
            }];
        }
        if (isInteractive) {
            [interactiveNodes addObject:node];
            // Critical sub-HIG tap target (<32pt vs Apple's 44pt guideline) on enabled controls.
            if ([node[@"enabled"] boolValue] && w >= 4.0 && h >= 4.0 && (w < 32.0 || h < 32.0)) {
                [anomalies addObject:@{
                    @"code": @"undersized_tap_target",
                    @"severity": @"P3",
                    @"category": @"accessibility",
                    @"ref": [@"@" stringByAppendingString:(node[@"ref"] ?: @"")],
                    @"detail": [NSString stringWithFormat:@"Interactive %@ \"%@\" is %.0fx%.0fpt (<32pt critical floor; HIG minimum is 44pt).", role, label.length > 40 ? [label substringToIndex:40] : label, w, h],
                }];
            }
        }
    }

    NSMutableDictionary<NSNumber *, NSNumber *> *parentByIndex = [NSMutableDictionary dictionary];
    NSMutableDictionary<NSNumber *, NSString *> *refByIndex = [NSMutableDictionary dictionary];
    for (NSDictionary *node in nodes) {
        if (node[@"parentIndex"]) parentByIndex[node[@"index"]] = node[@"parentIndex"];
        if (node[@"ref"]) refByIndex[node[@"index"]] = [@"@" stringByAppendingString:node[@"ref"]];
    }

    BOOL (^nodeInSystemBar)(NSInteger, id) = ^BOOL(NSInteger idx, id obj) {
        if (gr_isInsideSystemBar(obj)) return YES;
        NSNumber *cur = parentByIndex[@(idx)];
        int guard = 0;
        while (cur && guard++ < 16) {
            NSString *pRef = refByIndex[cur];
            id pObj = pRef ? gRefMap[pRef] : nil;
            if (gr_isInsideSystemBar(pObj)) return YES;
            cur = parentByIndex[cur];
        }
        return NO;
    };

    BOOL (^nodeInScrollableList)(NSInteger, id) = ^BOOL(NSInteger idx, id obj) {
        if (gr_isInsideScrollableScrollView(obj)) return YES;
        NSNumber *cur = parentByIndex[@(idx)];
        int guard = 0;
        while (cur && guard++ < 16) {
            NSString *pRef = refByIndex[cur];
            id pObj = pRef ? gRefMap[pRef] : nil;
            if (gr_isInsideScrollableScrollView(pObj)) return YES;
            cur = parentByIndex[cur];
        }
        return NO;
    };

    NSUInteger cap = MIN(interactiveNodes.count, 50);
    for (NSUInteger i = 0; i < cap && anomalies.count < 25; i += 1) {
        NSDictionary *a = interactiveNodes[i];
        if (![a[@"enabled"] boolValue]) continue;
        NSDictionary *ra = a[@"rect"];
        CGRect fa = CGRectMake([ra[@"x"] doubleValue], [ra[@"y"] doubleValue], [ra[@"width"] doubleValue], [ra[@"height"] doubleValue]);
        NSInteger idxA = [a[@"index"] integerValue];
        NSInteger parA = [a[@"parentIndex"] integerValue];
        id objA = gRefMap[[@"@" stringByAppendingString:(a[@"ref"] ?: @"")]];
        BOOL inBarA = nodeInSystemBar(idxA, objA);
        NSString *roleA = a[@"type"] ?: @"";
        NSString *labelA = a[@"label"] ?: @"";
        for (NSUInteger j = i + 1; j < cap && anomalies.count < 25; j += 1) {
            NSDictionary *b = interactiveNodes[j];
            if (![b[@"enabled"] boolValue]) continue;
            NSInteger idxB = [b[@"index"] integerValue];
            NSInteger parB = [b[@"parentIndex"] integerValue];
            if (parA == idxB || parB == idxA
                || gr_isAncestorIndex(idxA, idxB, parentByIndex)
                || gr_isAncestorIndex(idxB, idxA, parentByIndex)) continue;
            // Skip pairs where both controls belong to UIKit system bar chrome
            // (e.g. UINavigationBar back button internals), while preserving
            // app-button vs UITabBar occlusion detection (tab-bar-covers-cta).
            id objB = gRefMap[[@"@" stringByAppendingString:(b[@"ref"] ?: @"")]];
            BOOL inBarB = nodeInSystemBar(idxB, objB);
            if (inBarA && inBarB) continue;
            // Skip standard iOS translucent bar scroll-under: a row inside a
            // vertically scrollable UIScrollView / SwiftUI List extends behind
            // UITabBar / UINavigationBar with adjustedContentInset so the user
            // can scroll it clear. Fixed controls outside a scrollable list
            // (like tab-bar-covers-cta pinned in a ZStack) still fire P2.
            if (inBarA != inBarB) {
                BOOL scrollBehind = inBarA ? nodeInScrollableList(idxB, objB) : nodeInScrollableList(idxA, objA);
                if (scrollBehind) continue;
            }
            NSDictionary *rb = b[@"rect"];
            CGRect fb = CGRectMake([rb[@"x"] doubleValue], [rb[@"y"] doubleValue], [rb[@"width"] doubleValue], [rb[@"height"] doubleValue]);
            CGRect inter = CGRectIntersection(fa, fb);
            if (CGRectIsNull(inter) || CGRectIsEmpty(inter)) continue;
            CGFloat interArea = inter.size.width * inter.size.height;
            CGFloat minArea = MIN(fa.size.width * fa.size.height, fb.size.width * fb.size.height);
            // Skip SwiftUI Toggle row + its inner unlabeled UISwitch sibling
            // (same parent, same value, inner switch completely contained in row).
            NSString *roleB = b[@"type"] ?: @"";
            NSString *labelB = b[@"label"] ?: @"";
            BOOL isToggleSwitchPair = parA == parB
                && (([roleA isEqualToString:@"switch"] && labelA.length == 0)
                    || ([roleB isEqualToString:@"switch"] && labelB.length == 0))
                && minArea > 0 && (interArea / minArea) > 0.90;
            if (isToggleSwitchPair) continue;
            if (minArea > 0 && (interArea / minArea) > 0.35) {
                [anomalies addObject:@{
                    @"code": @"overlapping_interactive",
                    @"severity": @"P2",
                    @"category": @"visual",
                    @"ref": [NSString stringWithFormat:@"@%@, @%@", a[@"ref"], b[@"ref"]],
                    @"detail": [NSString stringWithFormat:@"Interactive controls @%@ (\"%@\") and @%@ (\"%@\") overlap by %.0f%%.", a[@"ref"], a[@"label"] ?: @"", b[@"ref"], b[@"label"] ?: @"", (interArea / minArea) * 100.0],
                }];
            }
        }
    }

    // Detect active presented modal / alert sheet so drivers focus on top-most UI.
    NSDictionary *activeOverlay = nil;
    UIViewController *presented = window.rootViewController.presentedViewController;
    while (presented.presentedViewController) presented = presented.presentedViewController;
    if (presented && presented.view.window == window) {
        NSString *ovRole = [presented isKindOfClass:[UIAlertController class]] ? @"alertdialog" : @"dialog";
        NSString *ovTitle = gr_cleanString(presented.title ?: ([presented isKindOfClass:[UIAlertController class]] ? ((UIAlertController *)presented).title : @""));
        CGRect ovFrame = [presented.view convertRect:presented.view.bounds toView:window];
        NSMutableArray<NSString *> *ovRefs = [NSMutableArray array];
        for (NSDictionary *node in interactiveNodes) {
            NSDictionary *nr = node[@"rect"];
            CGPoint c = CGPointMake([nr[@"x"] doubleValue] + [nr[@"width"] doubleValue] / 2.0, [nr[@"y"] doubleValue] + [nr[@"height"] doubleValue] / 2.0);
            if (CGRectContainsPoint(ovFrame, c)) {
                [ovRefs addObject:[NSString stringWithFormat:@"@%@ [%@] \"%@\"", node[@"ref"], node[@"type"], node[@"label"] ?: @""]];
                if (ovRefs.count >= 12) break;
            }
        }
        if (ovRefs.count > 0 || ovTitle.length > 0) {
            activeOverlay = @{ @"role": ovRole, @"title": ovTitle ?: @"", @"refs": ovRefs };
        }
    }

    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    if (elapsedMs > 250.0) {
        [anomalies addObject:@{
            @"code": @"main_thread_hitch",
            @"severity": @"P3",
            @"category": @"functional",
            @"location": @"snapshot",
            @"detail": [NSString stringWithFormat:@"Main-thread UI snapshot took %.0fms (>250ms hitch threshold).", elapsedMs],
        }];
    }

    NSMutableDictionary *result = [NSMutableDictionary dictionaryWithDictionary:@{
        @"ok": @YES,
        @"appBundleId": bundleId,
        @"appName": appName,
        @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0),
        @"safeAreaInsets": @{ @"top": @(safeInsets.top), @"bottom": @(safeInsets.bottom), @"left": @(safeInsets.left), @"right": @(safeInsets.right) },
        @"windowBounds": @{ @"width": @(screenBounds.size.width), @"height": @(screenBounds.size.height) },
        @"nodes": nodes,
        @"anomalies": anomalies,
    }];
    if (activeOverlay) result[@"activeOverlay"] = activeOverlay;
    return result;
}

static NSData *gr_captureScreenshotPNG(double *outElapsedMs) {
    NSDate *start = [NSDate date];
    UIWindow *window = gr_activeWindow();
    if (!window) return nil;
    UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat defaultFormat];
    fmt.scale = 1.0;
    fmt.opaque = YES;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:window.bounds.size format:fmt];
    UIImage *img = [renderer imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
        BOOL drew = [window drawViewHierarchyInRect:window.bounds afterScreenUpdates:YES];
        if (!drew) [window.layer renderInContext:ctx.CGContext];
    }];
    NSData *png = UIImagePNGRepresentation(img);
    if (outElapsedMs) *outElapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return png;
}

// Enqueue a real IOHIDEvent digitizer touch through UIApplication._enqueueHIDEvent:
// (the exact entry point CoreSimulator mouse clicks & XCTest enter UIKit through),
// so SwiftUI .onTapGesture, Button, Toggle, and React Native Fabric all receive
// authentic iOS touch events with zero XCTest IPC.
typedef void *GRIOHIDEventRef;
typedef GRIOHIDEventRef (*GRCreateDigitizerEventFn)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef GRIOHIDEventRef (*GRCreateFingerEventFn)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef void (*GRAppendEventFn)(GRIOHIDEventRef, GRIOHIDEventRef, uint32_t);
typedef void (*GRSetIntValFn)(GRIOHIDEventRef, uint32_t, CFIndex);
typedef void (*GRSetSenderIdFn)(GRIOHIDEventRef, uint64_t);
typedef void (*GRBKSSetDigitizerInfoFn)(GRIOHIDEventRef, uint32_t, uint8_t, uint8_t, CFStringRef, CFTimeInterval, float);

static GRIOHIDEventRef gr_makeDigitizerTouchEvent(UIWindow *window, CGPoint windowPoint, BOOL isDown) {
    static void *iokit = NULL;
    static void *bks = NULL;
    static GRCreateDigitizerEventFn createParent = NULL;
    static GRCreateFingerEventFn createFinger = NULL;
    static GRAppendEventFn appendEvent = NULL;
    static GRSetIntValFn setIntVal = NULL;
    static GRSetSenderIdFn setSenderId = NULL;
    static GRBKSSetDigitizerInfoFn bksSetDigitizerInfo = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_LAZY);
        if (iokit) {
            createParent = (GRCreateDigitizerEventFn)dlsym(iokit, "IOHIDEventCreateDigitizerEvent");
            createFinger = (GRCreateFingerEventFn)dlsym(iokit, "IOHIDEventCreateDigitizerFingerEvent");
            appendEvent = (GRAppendEventFn)dlsym(iokit, "IOHIDEventAppendEvent");
            setIntVal = (GRSetIntValFn)dlsym(iokit, "IOHIDEventSetIntegerValue");
            setSenderId = (GRSetSenderIdFn)dlsym(iokit, "IOHIDEventSetSenderID");
        }
        bks = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_LAZY);
        if (bks) {
            bksSetDigitizerInfo = (GRBKSSetDigitizerInfoFn)dlsym(bks, "BKSHIDEventSetDigitizerInfo");
        }
    });
    if (!createParent || !createFinger || !appendEvent) return NULL;
    uint64_t ts = mach_absolute_time();
    // kIOHIDDigitizerEventRange (1<<0) | kIOHIDDigitizerEventTouch (1<<1) | kIOHIDDigitizerEventPosition (1<<2)
    uint32_t mask = isDown ? (1u | 2u | 4u) : (1u | 2u);
    GRIOHIDEventRef parent = createParent(kCFAllocatorDefault, ts, 3 /* Hand */, 0, 0, mask, 0, windowPoint.x, windowPoint.y, 0, 0, 0, isDown, isDown, 0);
    if (!parent) return NULL;
    if (setIntVal) {
        // kIOHIDEventFieldDigitizerIsDisplayIntegrated = 0x0b0019, Collection = 0x0b0012
        setIntVal(parent, 0x0b0019, 1);
        setIntVal(parent, 0x0b0012, 1);
    }
    GRIOHIDEventRef finger = createFinger(kCFAllocatorDefault, ts, 1, 2, mask, windowPoint.x, windowPoint.y, 0, 0, 0, isDown, isDown, 0);
    if (finger) {
        if (setIntVal) setIntVal(finger, 0x0b0019, 1);
        appendEvent(parent, finger, 0);
        CFRelease(finger);
    }
    if (setSenderId) setSenderId(parent, 0x8000000817319372ULL);
    if (bksSetDigitizerInfo && window) {
        SEL ctxSel = NSSelectorFromString(@"_contextId");
        if ([window respondsToSelector:ctxSel]) {
            uint32_t ctxId = ((uint32_t (*)(id, SEL))objc_msgSend)(window, ctxSel);
            bksSetDigitizerInfo(parent, ctxId, 0, 0, NULL, 0, 0);
        }
    }
    return parent;
}

static BOOL gr_dispatchEnqueueHIDTap(UIWindow *window, CGPoint windowPoint) {
    UIApplication *app = UIApplication.sharedApplication;
    SEL enqueueSel = NSSelectorFromString(@"_enqueueHIDEvent:");
    if (![app respondsToSelector:enqueueSel]) return NO;
    GRIOHIDEventRef hidDown = gr_makeDigitizerTouchEvent(window, windowPoint, YES);
    if (!hidDown) return NO;
    ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(app, enqueueSel, hidDown);
    CFRelease(hidDown);
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.04]];
    GRIOHIDEventRef hidUp = gr_makeDigitizerTouchEvent(window, windowPoint, NO);
    if (hidUp) {
        ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(app, enqueueSel, hidUp);
        CFRelease(hidUp);
    }
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.04]];
    return YES;
}

// Synthesize a real UIKit UITouch tap (Began -> Ended) through UIApplication
// sendEvent: (attaching gestureRecognizers + IOHIDEvent so SwiftUI GestureGraph
// and React Native Fabric RCTSurfaceTouchHandler both fire natively in-process!).
static BOOL gr_dispatchSyntheticTouchTap(UIWindow *window, CGPoint windowPoint) {
    if (!window) return NO;
    UIView *hitView = [window hitTest:windowPoint withEvent:nil];
    if (!hitView) return NO;

    UIApplication *app = UIApplication.sharedApplication;
    SEL touchesEventSel = NSSelectorFromString(@"_touchesEvent");
    if (![app respondsToSelector:touchesEventSel]) return NO;
    UIEvent *event = ((id (*)(id, SEL))objc_msgSend)(app, touchesEventSel);
    if (!event) return NO;

    UITouch *touch = [[UITouch alloc] init];
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;

    SEL setWindowSel = NSSelectorFromString(@"setWindow:");
    SEL setViewSel = NSSelectorFromString(@"setView:");
    SEL setTapCountSel = NSSelectorFromString(@"setTapCount:");
    SEL setIsTapSel = NSSelectorFromString(@"setIsTap:");
    SEL setPhaseSel = NSSelectorFromString(@"setPhase:");
    SEL setTimestampSel = NSSelectorFromString(@"setTimestamp:");
    SEL setLocationSel = NSSelectorFromString(@"_setLocationInWindow:resetPrevious:");
    SEL setFirstTouchSel = NSSelectorFromString(@"_setIsFirstTouchForView:");
    SEL setHidEventSel = NSSelectorFromString(@"_setHidEvent:");
    SEL setEventHidSel = NSSelectorFromString(@"_setHIDEvent:");
    SEL addGRSel = NSSelectorFromString(@"_addGestureRecognizer:");
    SEL clearTouchesSel = NSSelectorFromString(@"_clearTouches");
    SEL addTouchSel = NSSelectorFromString(@"_addTouch:forDelayedDelivery:");

    if (![touch respondsToSelector:setLocationSel] || ![event respondsToSelector:addTouchSel]) {
        return NO;
    }

    if ([touch respondsToSelector:setWindowSel]) ((void (*)(id, SEL, id))objc_msgSend)(touch, setWindowSel, window);
    if ([touch respondsToSelector:setViewSel]) ((void (*)(id, SEL, id))objc_msgSend)(touch, setViewSel, hitView);
    if ([touch respondsToSelector:setTapCountSel]) ((void (*)(id, SEL, NSUInteger))objc_msgSend)(touch, setTapCountSel, 1);
    if ([touch respondsToSelector:setIsTapSel]) ((void (*)(id, SEL, BOOL))objc_msgSend)(touch, setIsTapSel, YES);
    if ([touch respondsToSelector:setFirstTouchSel]) ((void (*)(id, SEL, BOOL))objc_msgSend)(touch, setFirstTouchSel, YES);
    ((void (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(touch, setLocationSel, windowPoint, YES);

    // Attach every UIGestureRecognizer on hitView and its ancestor chain
    // (including SwiftUI's _UIHostingView GestureRecognizer and RN's RCTSurfaceTouchHandler!).
    if ([touch respondsToSelector:addGRSel]) {
        for (UIView *v = hitView; v != nil; v = v.superview) {
            for (UIGestureRecognizer *gr in v.gestureRecognizers) {
                if (gr.enabled) ((void (*)(id, SEL, id))objc_msgSend)(touch, addGRSel, gr);
            }
        }
    }

    GRIOHIDEventRef hidDown = gr_makeDigitizerTouchEvent(window, windowPoint, YES);
    if (hidDown) {
        if ([touch respondsToSelector:setHidEventSel]) ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(touch, setHidEventSel, hidDown);
        if ([event respondsToSelector:setEventHidSel]) ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(event, setEventHidSel, hidDown);
    }

    // Phase: Began
    if ([touch respondsToSelector:setPhaseSel]) ((void (*)(id, SEL, UITouchPhase))objc_msgSend)(touch, setPhaseSel, UITouchPhaseBegan);
    if ([touch respondsToSelector:setTimestampSel]) ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTimestampSel, now);
    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, addTouchSel, touch, NO);
    [app sendEvent:event];
    if (hidDown) CFRelease(hidDown);

    // Let one runloop tick process Began before sending Ended
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.03]];

    GRIOHIDEventRef hidUp = gr_makeDigitizerTouchEvent(window, windowPoint, NO);
    if (hidUp) {
        if ([touch respondsToSelector:setHidEventSel]) ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(touch, setHidEventSel, hidUp);
        if ([event respondsToSelector:setEventHidSel]) ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(event, setEventHidSel, hidUp);
    }

    // Phase: Ended
    if ([touch respondsToSelector:setPhaseSel]) ((void (*)(id, SEL, UITouchPhase))objc_msgSend)(touch, setPhaseSel, UITouchPhaseEnded);
    if ([touch respondsToSelector:setTimestampSel]) ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTimestampSel, NSProcessInfo.processInfo.systemUptime);
    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, addTouchSel, touch, NO);
    [app sendEvent:event];
    if (hidUp) CFRelease(hidUp);

    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    return YES;
}

static BOOL gr_tryAccessibilityActivateWithAncestors(id obj) {
    id cur = obj;
    for (int hop = 0; hop < 5 && cur; hop += 1) {
        if ([cur isKindOfClass:[UIWindow class]] || [cur isKindOfClass:[UIApplication class]]) break;
        if ([cur respondsToSelector:@selector(accessibilityActivate)] && [cur accessibilityActivate]) {
            return YES;
        }
        if ([cur respondsToSelector:@selector(accessibilityContainer)]) {
            id parent = [cur accessibilityContainer];
            if (parent == cur) break;
            cur = parent;
        } else if ([cur isKindOfClass:[UIView class]]) {
            cur = ((UIView *)cur).superview;
        } else {
            break;
        }
    }
    return NO;
}

static UIResponder *gr_findFirstResponder(UIView *root);

static BOOL gr_trySelectContextMenuCell(id obj) {
    if (![obj isKindOfClass:[UIView class]]) return NO;
    UIView *cur = (UIView *)obj;
    UICollectionViewCell *cell = nil;
    for (int hop = 0; hop < 8 && cur; hop += 1) {
        if ([cur isKindOfClass:[UICollectionViewCell class]]) {
            cell = (UICollectionViewCell *)cur;
            break;
        }
        cur = cur.superview;
    }
    if (!cell) return NO;
    NSString *cellCls = NSStringFromClass([cell class]) ?: @"";
    UICollectionView *cv = nil;
    for (UIView *p = cell.superview; p != nil; p = p.superview) {
        if ([p isKindOfClass:[UICollectionView class]]) {
            cv = (UICollectionView *)p;
            break;
        }
    }
    if (!cv) return NO;
    NSString *cvCls = NSStringFromClass([cv class]) ?: @"";
    NSString *cvSuperCls = cv.superview ? (NSStringFromClass([cv.superview class]) ?: @"") : @"";
    BOOL isContextMenu = [cellCls rangeOfString:@"ContextMenu"].location != NSNotFound
        || [cvCls rangeOfString:@"ContextMenu"].location != NSNotFound
        || [cvSuperCls rangeOfString:@"ContextMenu"].location != NSNotFound;
    if (!isContextMenu) return NO;
    NSIndexPath *ip = [cv indexPathForCell:cell];
    if (!ip) return NO;
    if ([cv.delegate respondsToSelector:@selector(collectionView:shouldSelectItemAtIndexPath:)]) {
        if (![cv.delegate collectionView:cv shouldSelectItemAtIndexPath:ip]) return NO;
    }
    [cv selectItemAtIndexPath:ip animated:NO scrollPosition:UICollectionViewScrollPositionNone];
    if ([cv.delegate respondsToSelector:@selector(collectionView:didSelectItemAtIndexPath:)]) {
        [cv.delegate collectionView:cv didSelectItemAtIndexPath:ip];
        return YES;
    }
    return NO;
}

static NSDictionary *gr_performTap(NSDictionary *body) {
    NSDate *start = [NSDate date];
    NSString *ref = body[@"ref"];
    id obj = ref ? gRefMap[ref] : nil;
    UIWindow *window = ([obj isKindOfClass:[UIView class]] && ((UIView *)obj).window)
        ? ((UIView *)obj).window
        : gr_activeWindow();

    CGPoint pt = CGPointZero;
    BOOL hasPt = NO;
    if (body[@"x"] && body[@"y"]) {
        pt = CGPointMake([body[@"x"] doubleValue], [body[@"y"] doubleValue]);
        hasPt = YES;
    } else if (ref && gRectMap[ref]) {
        CGRect r = [gRectMap[ref] CGRectValue];
        pt = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r));
        hasPt = YES;
    }

    NSString *method = @"none";
    BOOL ok = NO;

    // If a search bar or text field is currently first responder and we are
    // tapping a different control (e.g. a SwiftUI List result row under
    // .searchable), resign first responder first so UIKit/SwiftUI's search
    // controller does not swallow the tap or block NavigationStack pushes.
    if (window && ![obj isKindOfClass:[UITextField class]] && ![obj isKindOfClass:[UITextView class]]) {
        UIResponder *fr = gr_findFirstResponder(window);
        if (fr && fr != obj && ([fr isKindOfClass:[UITextField class]] || [fr isKindOfClass:[UITextView class]])) {
            [fr resignFirstResponder];
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
        }
    }

    UITabBar *tabBar = obj ? gr_findAncestorTabBar(obj) : nil;

    // 1. Direct UISwitch toggle
    if ([obj isKindOfClass:[UISwitch class]]) {
        UISwitch *sw = (UISwitch *)obj;
        [sw setOn:!sw.isOn animated:NO];
        [sw sendActionsForControlEvents:UIControlEventValueChanged];
        method = @"switch-toggle";
        ok = YES;
    }
    // 1b. Direct focus for editable text/search inputs
    else if ([obj isKindOfClass:[UITextField class]] || ([obj isKindOfClass:[UITextView class]] && ((UITextView *)obj).isEditable)) {
        [(UIResponder *)obj becomeFirstResponder];
        method = @"focus-input";
        ok = YES;
    }
    // 2. UITabBar item tap (resilient across iOS 18, iOS 26.2/26.5 Liquid Glass, and iOS 27)
    else if (tabBar) {
        UITabBarController *tbc = gr_findTabBarController(tabBar, window);
        NSString *targetLabel = gr_labelForObject(obj);
        NSUInteger targetIdx = NSNotFound;
        NSArray<UITabBarItem *> *items = tabBar.items;
        if (items.count > 0 && targetLabel.length > 0) {
            for (NSUInteger k = 0; k < items.count; k += 1) {
                NSString *t = gr_cleanString(items[k].title ?: items[k].accessibilityLabel ?: @"");
                if ([t caseInsensitiveCompare:targetLabel] == NSOrderedSame) {
                    targetIdx = k;
                    break;
                }
            }
        }
        if (targetIdx == NSNotFound && tbc && tbc.viewControllers.count > 0 && targetLabel.length > 0) {
            for (NSUInteger k = 0; k < tbc.viewControllers.count; k += 1) {
                UIViewController *child = tbc.viewControllers[k];
                NSString *t = gr_cleanString(child.tabBarItem.title ?: child.tabBarItem.accessibilityLabel ?: child.title ?: @"");
                if ([t caseInsensitiveCompare:targetLabel] == NSOrderedSame) {
                    targetIdx = k;
                    break;
                }
            }
        }
        BOOL enabled = YES;
        if ([obj isKindOfClass:[UIControl class]]) enabled = ((UIControl *)obj).isEnabled;
        if ([obj respondsToSelector:@selector(accessibilityTraits)]) {
            if (([obj accessibilityTraits] & UIAccessibilityTraitNotEnabled) != 0) enabled = NO;
        }
        if (enabled) {
            BOOL triedHid = NO;
            if ([obj isKindOfClass:[UIControl class]]) {
                UIControl *ctrl = (UIControl *)obj;
                UIControlEvents ev = ctrl.allControlEvents;
                if (ctrl.allTargets.count > 0 && (ev & (UIControlEventTouchUpInside | UIControlEventPrimaryActionTriggered | UIControlEventTouchDown)) != 0) {
                    UIControlEvents fire = (ev & UIControlEventPrimaryActionTriggered) ? UIControlEventPrimaryActionTriggered
                        : (ev & UIControlEventTouchUpInside) ? UIControlEventTouchUpInside
                        : UIControlEventTouchDown;
                    [ctrl sendActionsForControlEvents:fire];
                    method = @"tab-uicontrol-action";
                    ok = YES;
                }
            }
            if (!ok && window && hasPt && gr_dispatchEnqueueHIDTap(window, pt)) {
                method = @"tab-enqueue-hid";
                ok = YES;
                triedHid = YES;
            }
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
            // Verify tab switch took effect when targeting a different tab; cascade fallbacks if not.
            if (tbc && targetIdx != NSNotFound && targetIdx < tbc.viewControllers.count && tbc.selectedIndex != targetIdx) {
                if (!triedHid && window && hasPt && gr_dispatchEnqueueHIDTap(window, pt)) {
                    method = @"tab-fallback-hid";
                    ok = YES;
                    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
                }
                if (tbc.selectedIndex != targetIdx && gr_tryAccessibilityActivateWithAncestors(obj)) {
                    method = @"tab-fallback-ax";
                    ok = YES;
                    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
                }
                if (tbc.selectedIndex != targetIdx && window && hasPt && gr_dispatchSyntheticTouchTap(window, pt)) {
                    method = @"tab-fallback-touch";
                    ok = YES;
                    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
                }
                if (tbc.selectedIndex != targetIdx) {
                    UIViewController *dest = tbc.viewControllers[targetIdx];
                    BOOL allow = YES;
                    if ([tbc.delegate respondsToSelector:@selector(tabBarController:shouldSelectViewController:)]) {
                        allow = [tbc.delegate tabBarController:tbc shouldSelectViewController:dest];
                    }
                    if (allow) {
                        tbc.selectedIndex = targetIdx;
                        if (targetIdx < items.count && [tabBar.delegate respondsToSelector:@selector(tabBar:didSelectItem:)]) {
                            [tabBar.delegate tabBar:tabBar didSelectItem:items[targetIdx]];
                        }
                        if ([tbc.delegate respondsToSelector:@selector(tabBarController:didSelectViewController:)]) {
                            [tbc.delegate tabBarController:tbc didSelectViewController:dest];
                        }
                        method = @"tab-controller-select";
                        ok = YES;
                    }
                }
            }
        }
    }
    // 3. Native UIControl with verified target/action (skip silent no-ops on gesture-driven UIControls)
    else if ([obj isKindOfClass:[UIControl class]] && ((UIControl *)obj).isEnabled
             && ((UIControl *)obj).allTargets.count > 0
             && ((((UIControl *)obj).allControlEvents & (UIControlEventTouchUpInside | UIControlEventPrimaryActionTriggered)) != 0)) {
        UIControl *ctrl = (UIControl *)obj;
        UIControlEvents fire = (ctrl.allControlEvents & UIControlEventPrimaryActionTriggered)
            ? UIControlEventPrimaryActionTriggered
            : UIControlEventTouchUpInside;
        [ctrl sendActionsForControlEvents:fire];
        method = @"uicontrol-action";
        ok = YES;
    }
    // 4. UIAccessibilityAction accessibilityActivate (including SwiftUI ancestor row containers!)
    else if (obj && gr_tryAccessibilityActivateWithAncestors(obj)) {
        method = @"accessibility-activate";
        ok = YES;
    }
    // 5. UIMenu / _UIContextMenuCell selection (iOS 26 Picker/Menu popups)
    else if (obj && gr_trySelectContextMenuCell(obj)) {
        method = @"context-menu-select";
        ok = YES;
    }
    // 6. Enqueue real IOHIDEvent directly into UIKit's HID pipeline (same entry as
    // CoreSimulator mouse clicks & XCTest), falling back to synthetic UITouch sendEvent:.
    else if (window && hasPt && gr_dispatchEnqueueHIDTap(window, pt)) {
        method = @"enqueue-hid-event";
        ok = YES;
    }
    else if (window && hasPt && gr_dispatchSyntheticTouchTap(window, pt)) {
        method = @"synthetic-uitouch-hid";
        ok = YES;
    }

    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return @{
        @"ok": @(ok),
        @"method": method,
        @"point": @{ @"x": @(pt.x), @"y": @(pt.y) },
        @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0),
    };
}

static UIView *gr_findTextInput(UIView *root) {
    if (!root || root.hidden || root.alpha <= 0.01) return nil;
    if ([root isKindOfClass:[UITextField class]] || ([root isKindOfClass:[UITextView class]] && ((UITextView *)root).isEditable)) {
        return root;
    }
    for (UIView *sub in root.subviews) {
        UIView *found = gr_findTextInput(sub);
        if (found) return found;
    }
    return nil;
}

static UIResponder *gr_findFirstResponder(UIView *root) {
    if (!root) return nil;
    if (root.isFirstResponder) return root;
    for (UIView *sub in root.subviews) {
        UIResponder *r = gr_findFirstResponder(sub);
        if (r) return r;
    }
    return nil;
}

static NSDictionary *gr_performType(NSDictionary *body) {
    NSDate *start = [NSDate date];
    NSString *ref = body[@"ref"];
    NSString *text = body[@"text"] ?: @"";
    id obj = ref ? gRefMap[ref] : gr_findFirstResponder(gr_activeWindow());
    if ([obj isKindOfClass:[UIView class]] && ![obj isKindOfClass:[UITextField class]] && ![obj isKindOfClass:[UITextView class]]) {
        UIView *nested = gr_findTextInput((UIView *)obj);
        if (nested) obj = nested;
    }
    if (!obj && !ref) obj = gr_findTextInput(gr_activeWindow());
    BOOL ok = NO;
    NSString *method = @"none";
    if ([obj isKindOfClass:[UITextField class]]) {
        UITextField *tf = (UITextField *)obj;
        [tf becomeFirstResponder];
        tf.text = text;
        [tf sendActionsForControlEvents:UIControlEventEditingChanged];
        method = @"uitextfield-set";
        ok = YES;
    } else if ([obj isKindOfClass:[UITextView class]]) {
        UITextView *tv = (UITextView *)obj;
        [tv becomeFirstResponder];
        tv.text = text;
        if ([tv.delegate respondsToSelector:@selector(textViewDidChange:)]) {
            [tv.delegate textViewDidChange:tv];
        }
        method = @"uitextview-set";
        ok = YES;
    } else if (obj && [obj conformsToProtocol:@protocol(UIKeyInput)]) {
        [(id<UIKeyInput>)obj insertText:text];
        method = @"uikeyinput-insert";
        ok = YES;
    }
    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return @{ @"ok": @(ok), @"method": method, @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0) };
}

static UIViewController *gr_topViewController(UIViewController *vc) {
    if (!vc) return nil;
    if (vc.presentedViewController) return gr_topViewController(vc.presentedViewController);
    if ([vc isKindOfClass:[UINavigationController class]]) {
        return gr_topViewController(((UINavigationController *)vc).visibleViewController);
    }
    if ([vc isKindOfClass:[UITabBarController class]]) {
        return gr_topViewController(((UITabBarController *)vc).selectedViewController);
    }
    return vc;
}

static UINavigationController *gr_findActiveNavigationController(UIViewController *vc) {
    if (!vc) return nil;
    if (vc.presentedViewController && !vc.presentedViewController.isBeingDismissed) {
        UINavigationController *n = gr_findActiveNavigationController(vc.presentedViewController);
        if (n) return n;
    }
    if ([vc isKindOfClass:[UITabBarController class]]) {
        return gr_findActiveNavigationController(((UITabBarController *)vc).selectedViewController);
    }
    if ([vc isKindOfClass:[UINavigationController class]]) {
        UINavigationController *nav = (UINavigationController *)vc;
        UINavigationController *nested = gr_findActiveNavigationController(nav.visibleViewController);
        if (nested) return nested;
        if (nav.viewControllers.count > 1) return nav;
        return nil;
    }
    for (UIViewController *child in vc.childViewControllers) {
        UINavigationController *n = gr_findActiveNavigationController(child);
        if (n) return n;
    }
    return nil;
}

static NSDictionary *gr_performBack(void) {
    NSDate *start = [NSDate date];
    BOOL ok = NO;
    NSString *method = @"none";
    UIWindow *window = gr_activeWindow();
    UIViewController *top = gr_topViewController(window.rootViewController);
    UINavigationController *activeNav = gr_findActiveNavigationController(window.rootViewController);
    if (activeNav && activeNav.viewControllers.count > 1) {
        [activeNav popViewControllerAnimated:NO];
        method = @"nav-pop";
        ok = YES;
    } else if (top.presentingViewController) {
        [top dismissViewControllerAnimated:NO completion:nil];
        method = @"modal-dismiss";
        ok = YES;
    } else {
        // Fallback: look for an enabled visible "Back", "BackButton", or "Close" button
        for (NSString *ref in gRefMap) {
            id obj = gRefMap[ref];
            if ([obj isKindOfClass:[UIControl class]] && !((UIControl *)obj).isEnabled) continue;
            if ([obj respondsToSelector:@selector(accessibilityTraits)]
                && ([obj accessibilityTraits] & UIAccessibilityTraitNotEnabled) != 0) continue;
            NSString *lbl = gr_labelForObject(obj);
            if ([lbl caseInsensitiveCompare:@"Back"] == NSOrderedSame
                || [lbl caseInsensitiveCompare:@"BackButton"] == NSOrderedSame
                || [lbl caseInsensitiveCompare:@"Close"] == NSOrderedSame) {
                NSDictionary *r = gr_performTap(@{ @"ref": ref });
                ok = [r[@"ok"] boolValue];
                method = [@"back-tap:" stringByAppendingString:(r[@"method"] ?: @"none")];
                break;
            }
        }
    }
    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return @{ @"ok": @(ok), @"method": method, @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0) };
}

static BOOL gr_dispatchEnqueueHIDDrag(UIWindow *window, CGPoint from, CGPoint to, int steps, double durationSec) {
    UIApplication *app = UIApplication.sharedApplication;
    SEL enqueueSel = NSSelectorFromString(@"_enqueueHIDEvent:");
    if (!window || ![app respondsToSelector:enqueueSel]) return NO;
    GRIOHIDEventRef hidDown = gr_makeDigitizerTouchEvent(window, from, YES);
    if (!hidDown) return NO;
    ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(app, enqueueSel, hidDown);
    CFRelease(hidDown);
    int nSteps = MAX(1, steps);
    double stepDelay = MAX(0.01, durationSec / (double)nSteps);
    for (int i = 1; i <= nSteps; i += 1) {
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:stepDelay]];
        CGFloat t = (CGFloat)i / (CGFloat)nSteps;
        CGPoint cur = CGPointMake(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        GRIOHIDEventRef hidMove = gr_makeDigitizerTouchEvent(window, cur, YES);
        if (hidMove) {
            ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(app, enqueueSel, hidMove);
            CFRelease(hidMove);
        }
    }
    GRIOHIDEventRef hidUp = gr_makeDigitizerTouchEvent(window, to, NO);
    if (hidUp) {
        ((void (*)(id, SEL, GRIOHIDEventRef))objc_msgSend)(app, enqueueSel, hidUp);
        CFRelease(hidUp);
    }
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.04]];
    return YES;
}

static BOOL gr_dispatchSyntheticDrag(UIWindow *window, CGPoint from, CGPoint to, int steps, double durationSec) {
    if (gr_dispatchEnqueueHIDDrag(window, from, to, steps, durationSec)) return YES;
    if (!window) return NO;
    UIView *hitView = [window hitTest:from withEvent:nil];
    if (!hitView) return NO;
    UIApplication *app = UIApplication.sharedApplication;
    SEL touchesEventSel = NSSelectorFromString(@"_touchesEvent");
    if (![app respondsToSelector:touchesEventSel]) return NO;
    UIEvent *event = ((id (*)(id, SEL))objc_msgSend)(app, touchesEventSel);
    if (!event) return NO;

    UITouch *touch = [[UITouch alloc] init];
    SEL setWindowSel = NSSelectorFromString(@"setWindow:");
    SEL setViewSel = NSSelectorFromString(@"setView:");
    SEL setTapCountSel = NSSelectorFromString(@"setTapCount:");
    SEL setPhaseSel = NSSelectorFromString(@"setPhase:");
    SEL setTimestampSel = NSSelectorFromString(@"setTimestamp:");
    SEL setLocationSel = NSSelectorFromString(@"_setLocationInWindow:resetPrevious:");
    SEL setFirstTouchSel = NSSelectorFromString(@"_setIsFirstTouchForView:");
    SEL clearTouchesSel = NSSelectorFromString(@"_clearTouches");
    SEL addTouchSel = NSSelectorFromString(@"_addTouch:forDelayedDelivery:");
    if (![touch respondsToSelector:setLocationSel] || ![event respondsToSelector:addTouchSel]) return NO;

    if ([touch respondsToSelector:setWindowSel]) ((void (*)(id, SEL, id))objc_msgSend)(touch, setWindowSel, window);
    if ([touch respondsToSelector:setViewSel]) ((void (*)(id, SEL, id))objc_msgSend)(touch, setViewSel, hitView);
    if ([touch respondsToSelector:setTapCountSel]) ((void (*)(id, SEL, NSUInteger))objc_msgSend)(touch, setTapCountSel, 1);
    if ([touch respondsToSelector:setFirstTouchSel]) ((void (*)(id, SEL, BOOL))objc_msgSend)(touch, setFirstTouchSel, YES);
    ((void (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(touch, setLocationSel, from, YES);
    if ([touch respondsToSelector:setPhaseSel]) ((void (*)(id, SEL, UITouchPhase))objc_msgSend)(touch, setPhaseSel, UITouchPhaseBegan);
    if ([touch respondsToSelector:setTimestampSel]) ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTimestampSel, NSProcessInfo.processInfo.systemUptime);
    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, addTouchSel, touch, NO);
    [app sendEvent:event];

    double stepDelay = durationSec / MAX(1, steps);
    for (int i = 1; i <= steps; i += 1) {
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:stepDelay]];
        CGFloat t = (CGFloat)i / (CGFloat)MAX(1, steps);
        CGPoint cur = CGPointMake(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        ((void (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(touch, setLocationSel, cur, NO);
        if ([touch respondsToSelector:setPhaseSel]) ((void (*)(id, SEL, UITouchPhase))objc_msgSend)(touch, setPhaseSel, UITouchPhaseMoved);
        if ([touch respondsToSelector:setTimestampSel]) ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTimestampSel, NSProcessInfo.processInfo.systemUptime);
        if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
        ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, addTouchSel, touch, NO);
        [app sendEvent:event];
    }

    if ([touch respondsToSelector:setPhaseSel]) ((void (*)(id, SEL, UITouchPhase))objc_msgSend)(touch, setPhaseSel, UITouchPhaseEnded);
    if ([touch respondsToSelector:setTimestampSel]) ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTimestampSel, NSProcessInfo.processInfo.systemUptime);
    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, addTouchSel, touch, NO);
    [app sendEvent:event];
    if ([event respondsToSelector:clearTouchesSel]) ((void (*)(id, SEL))objc_msgSend)(event, clearTouchesSel);
    return YES;
}

static UIScrollView *gr_findScrollView(UIView *root) {
    if (!root || root.hidden || root.alpha <= 0.01) return nil;
    if ([root isKindOfClass:[UIScrollView class]]) {
        UIScrollView *sv = (UIScrollView *)root;
        if (sv.contentSize.height > sv.bounds.size.height + 10.0) return sv;
    }
    for (UIView *sub in root.subviews) {
        UIScrollView *found = gr_findScrollView(sub);
        if (found) return found;
    }
    return nil;
}

static NSDictionary *gr_performScroll(NSDictionary *body) {
    NSDate *start = [NSDate date];
    NSString *dir = body[@"direction"] ?: @"down";
    NSString *ref = body[@"ref"];
    UIScrollView *sv = nil;
    if (ref && [gRefMap[ref] isKindOfClass:[UIScrollView class]]) sv = (UIScrollView *)gRefMap[ref];
    if (!sv) sv = gr_findScrollView(gr_activeWindow());
    BOOL ok = NO;
    if (sv) {
        CGFloat stepY = sv.bounds.size.height * 0.65;
        CGFloat stepX = sv.bounds.size.width * 0.65;
        CGPoint offset = sv.contentOffset;
        if ([dir isEqualToString:@"down"]) offset.y += stepY;
        else if ([dir isEqualToString:@"up"]) offset.y -= stepY;
        else if ([dir isEqualToString:@"right"]) offset.x += stepX;
        else if ([dir isEqualToString:@"left"]) offset.x -= stepX;
        CGFloat minY = -sv.adjustedContentInset.top;
        CGFloat maxY = MAX(minY, sv.contentSize.height - sv.bounds.size.height + sv.adjustedContentInset.bottom);
        CGFloat minX = -sv.adjustedContentInset.left;
        CGFloat maxX = MAX(minX, sv.contentSize.width - sv.bounds.size.width + sv.adjustedContentInset.right);
        offset.y = MAX(minY, MIN(maxY, offset.y));
        offset.x = MAX(minX, MIN(maxX, offset.x));
        [sv setContentOffset:offset animated:NO];
        ok = YES;
    }
    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return @{ @"ok": @(ok), @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0) };
}

// Deliver a deep link directly in-process to UIApplicationDelegate,
// UISceneDelegate, or React Native's RCTLinkingManager so custom URL schemes
// bypass SpringBoard's out-of-process "Open in <App>?" confirmation alert.
static NSDictionary *gr_performOpenURL(NSDictionary *body) {
    NSDate *start = [NSDate date];
    NSString *urlStr = [body[@"url"] isKindOfClass:[NSString class]] ? body[@"url"] : @"";
    NSURL *url = urlStr.length > 0 ? [NSURL URLWithString:urlStr] : nil;
    if (!url) {
        return @{ @"ok": @NO, @"method": @"invalid-url", @"elapsedMs": @(0) };
    }

    UIApplication *app = UIApplication.sharedApplication;
    id<UIApplicationDelegate> appDelegate = app.delegate;
    BOOL handled = NO;
    NSMutableArray<NSString *> *methods = [NSMutableArray array];

    if (appDelegate && [appDelegate respondsToSelector:@selector(application:openURL:options:)]) {
        BOOL r = [appDelegate application:app openURL:url options:@{}];
        if (r) {
            handled = YES;
            [methods addObject:@"app-delegate-openURL"];
        }
    }

    if (!handled) {
        Class ctxClass = NSClassFromString(@"UIOpenURLContext");
        SEL initSel = NSSelectorFromString(@"initWithURL:options:");
        if (ctxClass && ![ctxClass instancesRespondToSelector:initSel]) {
            initSel = NSSelectorFromString(@"_initWithURL:options:");
        }
        if (ctxClass && [ctxClass instancesRespondToSelector:initSel]) {
            id ctx = ((id (*)(id, SEL, id, id))objc_msgSend)([ctxClass alloc], initSel, url, nil);
            if (ctx) {
                NSSet *contexts = [NSSet setWithObject:ctx];
                for (UIScene *scene in app.connectedScenes) {
                    if (scene.delegate && [scene.delegate respondsToSelector:@selector(scene:openURLContexts:)]) {
                        [scene.delegate scene:scene openURLContexts:contexts];
                        handled = YES;
                        [methods addObject:@"scene-delegate-openURLContexts"];
                        break;
                    }
                }
            }
        }
    }

    if (!handled) {
        Class rctLinking = NSClassFromString(@"RCTLinkingManager");
        SEL rctSel = NSSelectorFromString(@"application:openURL:options:");
        if (rctLinking && [rctLinking respondsToSelector:rctSel]) {
            BOOL r = ((BOOL (*)(id, SEL, id, id, id))objc_msgSend)(rctLinking, rctSel, app, url, @{});
            if (r) {
                handled = YES;
                [methods addObject:@"rct-linking-manager"];
            }
        }
    }

    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.08]];
    double elapsedMs = -start.timeIntervalSinceNow * 1000.0;
    return @{
        @"ok": @(handled),
        @"method": methods.count > 0 ? [methods componentsJoinedByString:@"+"] : @"unhandled",
        @"url": urlStr,
        @"elapsedMs": @(round(elapsedMs * 100.0) / 100.0),
    };
}

static void gr_sendHttpResponse(int clientFd, int status, const char *contentType, NSData *payload) {
    const char *statusText = status == 200 ? "OK" : status == 404 ? "Not Found" : "Bad Request";
    NSString *header = [NSString stringWithFormat:
        @"HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %lu\r\nConnection: close\r\n\r\n",
        status, statusText, contentType, (unsigned long)payload.length];
    NSData *headerData = [header dataUsingEncoding:NSUTF8StringEncoding];
    send(clientFd, headerData.bytes, headerData.length, 0);
    if (payload.length > 0) send(clientFd, payload.bytes, payload.length, 0);
}

static void gr_handleClient(int clientFd) {
    char buf[65536];
    ssize_t n = recv(clientFd, buf, sizeof(buf) - 1, 0);
    if (n <= 0) { close(clientFd); return; }
    buf[n] = '\0';
    NSString *raw = [NSString stringWithUTF8String:buf];
    if (!raw) { close(clientFd); return; }

    NSArray<NSString *> *parts = [raw componentsSeparatedByString:@"\r\n\r\n"];
    NSString *head = parts.firstObject ?: @"";
    NSString *bodyStr = parts.count > 1 ? [[parts subarrayWithRange:NSMakeRange(1, parts.count - 1)] componentsJoinedByString:@"\r\n\r\n"] : @"";
    NSString *firstLine = [[head componentsSeparatedByString:@"\r\n"] firstObject] ?: @"";
    NSArray<NSString *> *reqParts = [firstLine componentsSeparatedByString:@" "];
    NSString *method = reqParts.count > 0 ? reqParts[0] : @"GET";
    NSString *path = reqParts.count > 1 ? reqParts[1] : @"/";

    NSDictionary *jsonBody = @{};
    if (bodyStr.length > 0) {
        id parsed = [NSJSONSerialization JSONObjectWithData:[bodyStr dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        if ([parsed isKindOfClass:[NSDictionary class]]) jsonBody = parsed;
    }

    if ([method isEqualToString:@"GET"] && [path isEqualToString:@"/health"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{
            UIWindow *w = gr_activeWindow();
            res = @{
                @"ok": @YES,
                @"pid": @(getpid()),
                @"bundleId": NSBundle.mainBundle.bundleIdentifier ?: @"unknown",
                @"hasWindow": @(w != nil),
                @"width": @(w ? w.bounds.size.width : 0),
                @"height": @(w ? w.bounds.size.height : 0),
            };
        });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"GET"] && [path isEqualToString:@"/snapshot"]) {
        gr_waitForTransitionsOffMainQueue(1.5);
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_buildSnapshot(); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"GET"] && [path isEqualToString:@"/screenshot"]) {
        gr_waitForTransitionsOffMainQueue(1.0);
        __block NSData *png = nil;
        __block double ms = 0;
        dispatch_sync(dispatch_get_main_queue(), ^{ png = gr_captureScreenshotPNG(&ms); });
        if (png) gr_sendHttpResponse(clientFd, 200, "image/png", png);
        else gr_sendHttpResponse(clientFd, 500, "application/json", [@"{\"ok\":false}" dataUsingEncoding:NSUTF8StringEncoding]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/tap"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_performTap(jsonBody); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/type"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_performType(jsonBody); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/scroll"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_performScroll(jsonBody); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/back"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_performBack(); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/open_url"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{ res = gr_performOpenURL(jsonBody); });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/swipe"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{
            NSDate *start = [NSDate date];
            CGPoint from = CGPointMake([jsonBody[@"fromX"] doubleValue], [jsonBody[@"fromY"] doubleValue]);
            CGPoint to = CGPointMake([jsonBody[@"toX"] doubleValue], [jsonBody[@"toY"] doubleValue]);
            double dur = jsonBody[@"durationMs"] ? [jsonBody[@"durationMs"] doubleValue] / 1000.0 : 0.25;
            BOOL ok = gr_dispatchSyntheticDrag(gr_activeWindow(), from, to, 8, dur);
            res = @{ @"ok": @(ok), @"elapsedMs": @(round(-start.timeIntervalSinceNow * 100000.0) / 100.0) };
        });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else if ([method isEqualToString:@"POST"] && [path isEqualToString:@"/longpress"]) {
        __block NSDictionary *res = nil;
        dispatch_sync(dispatch_get_main_queue(), ^{
            NSDate *start = [NSDate date];
            NSString *ref = jsonBody[@"ref"];
            CGPoint pt = CGPointZero;
            if (jsonBody[@"x"] && jsonBody[@"y"]) pt = CGPointMake([jsonBody[@"x"] doubleValue], [jsonBody[@"y"] doubleValue]);
            else if (ref && gRectMap[ref]) { CGRect r = [gRectMap[ref] CGRectValue]; pt = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r)); }
            BOOL ok = gr_dispatchSyntheticDrag(gr_activeWindow(), pt, pt, 2, 0.65);
            res = @{ @"ok": @(ok), @"elapsedMs": @(round(-start.timeIntervalSinceNow * 100000.0) / 100.0) };
        });
        gr_sendHttpResponse(clientFd, 200, "application/json", [NSJSONSerialization dataWithJSONObject:res options:0 error:nil]);
    } else {
        gr_sendHttpResponse(clientFd, 404, "application/json", [@"{\"ok\":false,\"error\":\"not_found\"}" dataUsingEncoding:NSUTF8StringEncoding]);
    }
    close(clientFd);
}

__attribute__((constructor))
static void gr_shim_init(void) {
    const char *portEnv = getenv("GREENROOM_SHIM_PORT");
    if (!portEnv || portEnv[0] == '\0') return;
    int port = atoi(portEnv);
    if (port <= 0 || port > 65535) return;

    gr_enableAccessibilityInProcess();

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        int serverFd = socket(AF_INET, SOCK_STREAM, 0);
        if (serverFd < 0) return;
        int opt = 1;
        setsockopt(serverFd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));
        struct sockaddr_in addr;
        memset(&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons((uint16_t)port);
        if (bind(serverFd, (struct sockaddr *)&addr, sizeof(addr)) != 0) { close(serverFd); return; }
        if (listen(serverFd, 16) != 0) { close(serverFd); return; }
        NSLog(@"[GreenroomShim] listening on 127.0.0.1:%d (pid=%d)", port, getpid());
        for (;;) {
            int clientFd = accept(serverFd, NULL, NULL);
            if (clientFd < 0) continue;
            gr_handleClient(clientFd);
        }
    });
}
