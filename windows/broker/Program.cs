using VPNSoft;

try {
    if (args is ["--service"]) WindowsService.Run();
    else if (args is ["--install", var owner]) WindowsService.Install(owner);
    else if (args is ["--preflight"]) {
        WindowsService.CheckPackage();
        Console.WriteLine("VPNSOFT_SETUP_READY");
    }
    else if (args is ["--set-protection", var scope, .. var apps])
        Broker.SetLocalProtection(WindowsService.InstallRoot, scope, apps);
    else if (args is ["--set-pinned-protection", var exitIp, .. var pinnedApps])
        Broker.SetLocalProtection(WindowsService.InstallRoot, "selected", pinnedApps, exitIp);
    else if (args is ["--check"]) Console.WriteLine(InternetGuard.PolicyScope());
    else return 2;
    return 0;
} catch (Exception error) {
    Console.Error.WriteLine(error.Message);
    return 1;
}
